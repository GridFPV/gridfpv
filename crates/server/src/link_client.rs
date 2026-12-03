//! The Director's end of the wire to a remote server (docs/primitives.md §13.4): one
//! [`Client`] per server and link token.
//!
//! It only ever connects outward, over HTTPS (plain HTTP is let through for this same
//! computer alone, §13.5). Every failure comes back as words a director can read.

use std::io::Write as _;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use gridfpv_events::PilotId;
use gridfpv_storage::{Chain, RawEntry};

use crate::events::EventId;
use crate::link::{LinkTrust, SavedClub};
use crate::remote::{
    PushAccount, PushAnswer, PushHeader, PushHeld, PushHello, PushPilot, PushPilotAccount,
    PushRefusal, PushRefused, PushRequest, PushStatus,
};

/// What went wrong talking to the server, in words for the director.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PushError {
    /// The server could not be reached, or what it said made no sense. Worth trying again.
    Server(String),
    /// The server did not take the token.
    Token,
    /// The server takes nothing from this Director for now, and says why: its club is
    /// archived (§13.2). The token is right. Nothing is sent until that changes.
    Closed(String),
}

impl std::fmt::Display for PushError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Server(why) | Self::Closed(why) => f.write_str(why),
            Self::Token => f.write_str(
                "The server did not take the link token. It may have been taken back, or it is for another server.",
            ),
        }
    }
}

/// What a server says it holds of one event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Held {
    /// None of it.
    Nothing,
    Some(PushStatus),
    /// It was removed on the server, which takes none of it until told to.
    Removed,
}

/// How much has gone to a server and come back from it, in bytes (§13.13). It counts what
/// Grid itself sends and reads: each request and answer, with its headers. What the
/// network adds around that (the secure connection, the packets) is not in it, so the
/// real figure on a phone's data plan is a little more.
#[derive(Debug, Default)]
pub struct Tally {
    sent: AtomicU64,
    received: AtomicU64,
}

impl Tally {
    /// Bytes sent so far.
    pub fn sent(&self) -> u64 {
        self.sent.load(Ordering::Relaxed)
    }

    /// Bytes received so far.
    pub fn received(&self) -> u64 {
        self.received.load(Ordering::Relaxed)
    }
}

/// A body smaller than this is sent as it is: packing it saves next to nothing.
const PACK_FROM: usize = 512;

/// A connection to one server, with one token: one saved club.
pub struct Client {
    http: reqwest::Client,
    base: String,
    token: String,
    /// The saved club this is for, by its id on the desk.
    club: String,
    tally: Arc<Tally>,
    /// The server said it takes packed (gzip) bodies. An older server does not.
    packs: AtomicBool,
}

impl Client {
    /// A client for a saved club. Fails only when its settings cannot make one (extra
    /// authorities that are not certificates).
    pub fn new(stored: &SavedClub) -> Result<Self, PushError> {
        let mut builder = crate::http::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(60))
            // The desk let through plain HTTP only for this same computer (§13.5).
            .https_only(stored.url.starts_with("https://"));
        match &stored.trust {
            LinkTrust::System => {}
            LinkTrust::ExtraAuthorities { pem } => {
                let certs = reqwest::Certificate::from_pem_bundle(pem.as_bytes())
                    .ok()
                    .filter(|certs| !certs.is_empty())
                    .ok_or_else(|| {
                        PushError::Server(
                            "The extra certificate authorities could not be read.".into(),
                        )
                    })?;
                builder = builder.tls_certs_merge(certs);
            }
        }
        let http = builder
            .build()
            .map_err(|e| PushError::Server(format!("The connection could not be set up: {e}")))?;
        Ok(Self {
            http,
            base: stored.url.clone(),
            token: stored.token.clone(),
            club: stored.id.clone(),
            tally: Arc::default(),
            packs: AtomicBool::new(false),
        })
    }

    /// Count what this client sends and reads on `tally`, with whatever else counts
    /// there. A Director keeps two connections to one server, and both use its data.
    pub fn counting_on(mut self, tally: Arc<Tally>) -> Self {
        self.tally = tally;
        self
    }

    /// What this client has sent and read.
    pub fn tally(&self) -> Arc<Tally> {
        self.tally.clone()
    }

    /// Send bigger bodies packed from here on. Only for a server that said it takes them
    /// ([`PushHello::packed`]).
    pub fn pack(&self, yes: bool) {
        self.packs.store(yes, Ordering::Relaxed);
    }

    /// Count a piece read from the stream of [`Client::listen`].
    pub fn count_received(&self, bytes: usize) {
        self.tally
            .received
            .fetch_add(bytes as u64, Ordering::Relaxed);
    }

    /// A request with this body, packed when the server takes that and it is worth it.
    fn with_body(
        &self,
        request: reqwest::RequestBuilder,
        body: Vec<u8>,
    ) -> reqwest::RequestBuilder {
        let request = request.header(reqwest::header::CONTENT_TYPE, "application/json");
        if !self.packs.load(Ordering::Relaxed) || body.len() < PACK_FROM {
            return request.body(body);
        }
        let mut packer = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        match packer.write_all(&body).and_then(|()| packer.finish()) {
            Ok(packed) => request
                .header(reqwest::header::CONTENT_ENCODING, "gzip")
                .body(packed),
            // Writing to memory does not fail. If it ever does, the body goes as it is.
            Err(_) => request.body(body),
        }
    }

    /// A request with this value as its JSON body.
    fn with_json<T: serde::Serialize>(
        &self,
        request: reqwest::RequestBuilder,
        value: &T,
    ) -> Result<reqwest::RequestBuilder, PushError> {
        let body = serde_json::to_vec(value)
            .map_err(|e| PushError::Server(format!("What to send could not be written: {e}")))?;
        Ok(self.with_body(request, body))
    }

    /// The saved club this client is for, by its id on the desk.
    pub fn club(&self) -> &str {
        &self.club
    }

    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        self.http
            .request(method, format!("{}{path}", self.base))
            .bearer_auth(&self.token)
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> Result<reqwest::Response, PushError> {
        let request = request
            .build()
            .map_err(|e| PushError::Server(format!("The request could not be made: {e}")))?;
        // The request line and each header line, then the body.
        let sent = request.method().as_str().len()
            + request.url().as_str().len()
            + 12
            + head_len(request.headers())
            + request
                .body()
                .and_then(|body| body.as_bytes())
                .map_or(0, <[u8]>::len);
        self.tally.sent.fetch_add(sent as u64, Ordering::Relaxed);
        let response = self.http.execute(request).await.map_err(|e| {
            PushError::Server(format!("The server could not be reached: {}", plain(e)))
        })?;
        // The status line and each header line now. The body is counted as it is read:
        // by its stated length here, or a piece at a time for the stream that never ends.
        let received =
            17 + head_len(response.headers()) + response.content_length().unwrap_or(0) as usize;
        self.count_received(received);
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Err(PushError::Token);
        }
        // The token is right and the server still turns the Director away, whatever was
        // asked. Its own words say why.
        if response.status() == reqwest::StatusCode::FORBIDDEN {
            let said = response
                .json::<crate::error::ProtocolError>()
                .await
                .map(|e| e.message)
                .unwrap_or_default();
            return Err(PushError::Closed(if said.is_empty() {
                "The server takes nothing from this Grid right now.".to_owned()
            } else {
                format!("The server said: {said}")
            }));
        }
        Ok(response)
    }

    /// Whatever else the server answered, as a reason.
    async fn unexpected(response: reqwest::Response) -> PushError {
        let status = response.status();
        let said = response
            .json::<crate::error::ProtocolError>()
            .await
            .map(|e| e.message)
            .unwrap_or_default();
        PushError::Server(if said.is_empty() {
            format!("The server answered {status}.")
        } else {
            format!("The server said: {said}")
        })
    }

    async fn read<T: serde::de::DeserializeOwned>(
        response: reqwest::Response,
    ) -> Result<T, PushError> {
        response.json::<T>().await.map_err(|e| {
            PushError::Server(format!(
                "The server's answer could not be read. Is this a Grid server? ({})",
                plain(e)
            ))
        })
    }

    /// Which club the token pushes into.
    pub async fn hello(&self) -> Result<PushHello, PushError> {
        let response = self
            .send(self.request(reqwest::Method::GET, "/push/hello"))
            .await?;
        if !response.status().is_success() {
            return Err(Self::unexpected(response).await);
        }
        Self::read(response).await
    }

    /// How much of an event the server holds.
    pub async fn held(&self, event: &EventId) -> Result<Held, PushError> {
        let path = format!("/push/events/{}", event.0);
        let response = self.send(self.request(reqwest::Method::GET, &path)).await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(Held::Nothing);
        }
        if response.status() == reqwest::StatusCode::CONFLICT {
            return Self::refused(response).await.map(|()| Held::Removed);
        }
        if !response.status().is_success() {
            return Err(Self::unexpected(response).await);
        }
        Self::read(response).await.map(Held::Some)
    }

    /// A `409` that is not about a batch can only be the event having been removed on the
    /// server. Anything else is an answer this Director does not know.
    async fn refused(response: reqwest::Response) -> Result<(), PushError> {
        let refused: PushRefused = Self::read(response).await?;
        match refused.reason {
            PushRefusal::Removed => Ok(()),
            other => Err(PushError::Server(format!(
                "The server gave an answer that was not expected ({other:?})."
            ))),
        }
    }

    /// What the server knows of every event of the club. `None` from a server too old to
    /// say.
    pub async fn events(&self) -> Result<Option<Vec<PushHeld>>, PushError> {
        let response = self
            .send(self.request(reqwest::Method::GET, "/push/events"))
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(Self::unexpected(response).await);
        }
        Self::read(response).await.map(Some)
    }

    /// Send an event's header. `false` when the event was removed on the server, which
    /// then takes nothing.
    pub async fn put_header(
        &self,
        event: &EventId,
        header: &PushHeader,
    ) -> Result<bool, PushError> {
        let path = format!("/push/events/{}", event.0);
        let response = self
            .send(self.with_json(self.request(reqwest::Method::PUT, &path), header)?)
            .await?;
        if response.status() == reqwest::StatusCode::CONFLICT {
            return Self::refused(response).await.map(|()| false);
        }
        if !response.status().is_success() {
            return Err(Self::unexpected(response).await);
        }
        Ok(true)
    }

    /// Send a run of entries that starts at `from`, where `before` is the chain of what is
    /// ahead of them. `Ok(Err(..))` is the server saying it did not take them, and why.
    pub async fn post_log(
        &self,
        event: &EventId,
        from: u64,
        before: Chain,
        entries: &[RawEntry],
    ) -> Result<Result<PushStatus, PushRefused>, PushError> {
        let path = format!("/push/events/{}/log", event.0);
        let response = self
            .send(self.with_body(
                self.request(reqwest::Method::POST, &path),
                log_body(from, before, entries, now_micros()).into_bytes(),
            ))
            .await?;
        if response.status() == reqwest::StatusCode::CONFLICT {
            return Self::read(response).await.map(Err);
        }
        if !response.status().is_success() {
            return Err(Self::unexpected(response).await);
        }
        Self::read(response).await.map(Ok)
    }

    /// Remove the server's copy of an event. Holding none is as good.
    pub async fn delete(&self, event: &EventId) -> Result<(), PushError> {
        let path = format!("/push/events/{}", event.0);
        let response = self
            .send(self.request(reqwest::Method::DELETE, &path))
            .await?;
        if response.status().is_success() || response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(());
        }
        Err(Self::unexpected(response).await)
    }

    /// Remove an event from the server, as someone who runs the club does on its page: the
    /// server keeps none of it and takes none of it until told to. Holding none is as good.
    /// A server from before this was built clears its copy and does not mark it.
    pub async fn remove(&self, event: &EventId) -> Result<(), PushError> {
        let path = format!("/push/events/{}?removed=true", event.0);
        let response = self
            .send(self.request(reqwest::Method::DELETE, &path))
            .await?;
        if response.status().is_success() || response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(());
        }
        Err(Self::unexpected(response).await)
    }

    /// Open the stream the server tells this Director things on (`GET /push/listen`). It
    /// stays open: read it a piece at a time with [`reqwest::Response::chunk`]. The server
    /// writes to it every few seconds, so a long silence means the connection is dead.
    pub async fn listen(&self) -> Result<reqwest::Response, PushError> {
        let response = self
            .send(
                self.request(reqwest::Method::GET, "/push/listen")
                    // No end is set for the whole answer: it never ends by itself.
                    .timeout(Duration::from_secs(60 * 60 * 24 * 365)),
            )
            .await?;
        if !response.status().is_success() {
            return Err(Self::unexpected(response).await);
        }
        Ok(response)
    }

    /// What pilots have asked for on the server and nobody has answered.
    pub async fn requests(&self) -> Result<Vec<PushRequest>, PushError> {
        let response = self
            .send(self.request(reqwest::Method::GET, "/push/requests"))
            .await?;
        if !response.status().is_success() {
            return Err(Self::unexpected(response).await);
        }
        Self::read(response).await
    }

    /// Answer one ask. `false` when the pilot is no longer waiting for it.
    pub async fn answer(&self, id: &str, answer: &PushAnswer) -> Result<bool, PushError> {
        let path = format!("/push/requests/{id}");
        let response = self
            .send(self.with_json(self.request(reqwest::Method::POST, &path), answer)?)
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(false);
        }
        if !response.status().is_success() {
            return Err(Self::unexpected(response).await);
        }
        Ok(true)
    }

    /// The club's pilots as the server knows them, each with the account that holds it.
    pub async fn pilots(&self) -> Result<Vec<PushPilot>, PushError> {
        let response = self
            .send(self.request(reqwest::Method::GET, "/push/pilots"))
            .await?;
        if !response.status().is_success() {
            return Err(Self::unexpected(response).await);
        }
        Self::read(response).await
    }

    /// Tell the server the pilots this Director has. It adds them to what the club knows.
    pub async fn put_pilots(&self, pilots: &[PushPilot]) -> Result<(), PushError> {
        let response = self
            .send(self.with_json(self.request(reqwest::Method::PUT, "/push/pilots"), &pilots)?)
            .await?;
        if !response.status().is_success() {
            return Err(Self::unexpected(response).await);
        }
        Ok(())
    }

    /// The club's members.
    pub async fn members(&self) -> Result<Vec<PushAccount>, PushError> {
        let response = self
            .send(self.request(reqwest::Method::GET, "/push/members"))
            .await?;
        if !response.status().is_success() {
            return Err(Self::unexpected(response).await);
        }
        Self::read(response).await
    }

    /// Say which member holds a pilot, or with `None` that nobody does.
    pub async fn set_account(
        &self,
        pilot: &PilotId,
        account: Option<&str>,
    ) -> Result<(), PushError> {
        let path = format!("/push/pilots/{}/account", pilot.0);
        let request = match account {
            Some(account) => self.with_json(
                self.request(reqwest::Method::PUT, &path),
                &PushPilotAccount {
                    account: account.to_owned(),
                },
            )?,
            None => self.request(reqwest::Method::DELETE, &path),
        };
        let response = self.send(request).await?;
        if !response.status().is_success() {
            return Err(Self::unexpected(response).await);
        }
        Ok(())
    }
}

/// About how many bytes a set of headers is on the wire: each as `name: value` and a line
/// end, and the empty line after them.
fn head_len(headers: &reqwest::header::HeaderMap) -> usize {
    headers
        .iter()
        .map(|(name, value)| name.as_str().len() + value.len() + 4)
        .sum::<usize>()
        + 2
}

/// A network error without the address in it twice, and with its cause.
pub(crate) fn plain(error: reqwest::Error) -> String {
    use std::error::Error;
    let error = error.without_url();
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        text = format!("{text}: {cause}");
        source = cause.source();
    }
    text
}

fn now_micros() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0)
}

/// The body of a log push. It is built as text so each entry goes as it is stored:
/// passing an entry through a JSON value would write its keys in another order, and the
/// server would hold other text than the chain was worked out from.
pub fn log_body(from: u64, before: Chain, entries: &[RawEntry], sent_at: i64) -> String {
    let mut body = format!(
        "{{\"from\":{from},\"before\":\"{}\",\"entries\":[",
        before.to_hex()
    );
    for (i, entry) in entries.iter().enumerate() {
        if i > 0 {
            body.push(',');
        }
        match entry.recorded_at {
            Some(at) => body.push_str(&format!("{{\"recorded_at\":{at},\"event\":")),
            None => body.push_str("{\"event\":"),
        }
        body.push_str(&entry.json);
        body.push('}');
    }
    body.push_str(&format!("],\"sent_at\":{sent_at}}}"));
    body
}
