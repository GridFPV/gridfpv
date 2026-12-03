//! Accounts over HTTP: who may ask for what, the session cookie, and requests another site
//! makes (docs/primitives.md §13.2, §13.7, §13.8).

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use gridfpv_serverd::accounts::{AccountId, InviteKind, NewInvite, NewSignIn, Role};
use gridfpv_serverd::app::{AppState, router};
use gridfpv_serverd::book::{BOOK_FILE, ClubId};
use gridfpv_serverd::people::{SESSION_COOKIE, now_ms};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;

struct Rig {
    _dir: tempfile::TempDir,
    state: AppState,
    app: Router,
}

/// A server with two clubs, so that what one club's director may do in the other can be
/// asked.
fn rig() -> Rig {
    rig_at(None)
}

fn rig_at(public_url: Option<&str>) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join(BOOK_FILE),
        r#"{"clubs":[{"id":"north","name":"North FPV"},{"id":"south","name":"South FPV"}]}"#,
    )
    .unwrap();
    let state = AppState::open(dir.path())
        .unwrap()
        .at(public_url.map(str::to_owned));
    Rig {
        app: router(state.clone()),
        state,
        _dir: dir,
    }
}

fn club(id: &str) -> ClubId {
    ClubId(id.into())
}

/// Someone with an account, and a session for it.
struct Person {
    id: AccountId,
    session: String,
}

impl Rig {
    /// Make an account the way one is made: an invite, used by someone who signed in.
    fn person(&self, name: &str, kind: InviteKind) -> Person {
        let now = now_ms();
        let expires_at = matches!(kind, InviteKind::Group { .. }).then_some(now + 86_400_000);
        let (_, secret) = self
            .state
            .accounts
            .new_invite(
                NewInvite {
                    kind,
                    label: name.into(),
                    max_uses: 5,
                    expires_at,
                },
                None,
                now,
            )
            .unwrap();
        let subject = format!("subject-of-{name}");
        let sign_in = NewSignIn {
            provider: "discord",
            subject: &subject,
            label: name,
        };
        let (account, _, session) = self
            .state
            .accounts
            .join_with_invite(&secret, &sign_in, name, now)
            .unwrap();
        Person {
            id: account.id,
            session,
        }
    }

    fn member(&self, name: &str, club_id: &str, role: Role) -> Person {
        self.person(
            name,
            InviteKind::Personal {
                club: club(club_id),
                role,
                pilot: None,
            },
        )
    }

    fn owner(&self, name: &str) -> Person {
        self.person(name, InviteKind::Owner)
    }
}

/// One request. `who` signs it with that person's session cookie.
async fn call(
    rig: &Rig,
    who: Option<&Person>,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    call_with(
        rig,
        who.map(|p| p.session.as_str()),
        method,
        path,
        body,
        &[],
    )
    .await
    .0
}

async fn call_with(
    rig: &Rig,
    session: Option<&str>,
    method: Method,
    path: &str,
    body: Option<Value>,
    headers: &[(&str, &str)],
) -> ((StatusCode, Value), Vec<String>) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::HOST, "grid.example.org");
    if let Some(session) = session {
        request = request.header(
            header::COOKIE,
            format!("other=1; {SESSION_COOKIE}={session}; more=2"),
        );
    }
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let request = match body {
        Some(body) => request
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap(),
        None => request.body(Body::empty()).unwrap(),
    };
    let response = rig.app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let cookies = response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .map(|v| v.to_str().unwrap().to_owned())
        .collect();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        ),
        cookies,
    )
}

// ── Who am I ────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_browser_that_is_not_signed_in_is_told_so_and_nothing_else() {
    let rig = rig();
    let (status, me) = call(&rig, None, Method::GET, "/api/me", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me, json!({}));
    // A cookie that is no session is the same as none.
    for junk in ["", "nonsense", "gfi_looks-like-an-invite"] {
        let ((status, me), _) =
            call_with(&rig, Some(junk), Method::GET, "/api/me", None, &[]).await;
        assert_eq!((status, me), (StatusCode::OK, json!({})), "{junk:?}");
    }
}

#[tokio::test]
async fn a_signed_in_browser_is_told_who_it_is_and_what_it_may_do() {
    let rig = rig();
    let ace = rig.member("Ace", "north", Role::Director);
    // Ace also flies with the other club.
    let (_, link) = rig
        .state
        .accounts
        .new_invite(
            NewInvite {
                kind: InviteKind::Personal {
                    club: club("south"),
                    role: Role::Pilot,
                    pilot: None,
                },
                label: "Ace".into(),
                max_uses: 1,
                expires_at: None,
            },
            None,
            now_ms(),
        )
        .unwrap();
    let (status, me) = call(
        &rig,
        Some(&ace),
        Method::POST,
        &format!("/api/invites/{link}/accept"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        me["account"]["clubs"],
        json!([
            {"club": {"id": "north", "name": "North FPV"}, "role": "Director"},
            {"club": {"id": "south", "name": "South FPV"}, "role": "Pilot"}
        ])
    );
    let (_, me) = call(&rig, Some(&ace), Method::GET, "/api/me", None).await;
    assert_eq!(me["account"]["id"], ace.id.0);
    assert_eq!(me["account"]["name"], "Ace");
    assert_eq!(me["account"]["owner"], false);
    assert_eq!(
        me["account"]["sign_ins"],
        json!([{"provider": "discord", "subject": "subject-of-Ace", "label": "Ace"}])
    );
    // The session's secret is never in an answer.
    assert!(!me.to_string().contains(&ace.session));
}

#[tokio::test]
async fn a_name_is_changed_by_its_own_account_only() {
    let rig = rig();
    let ace = rig.member("Ace", "north", Role::Pilot);
    let (status, me) = call(
        &rig,
        Some(&ace),
        Method::PATCH,
        "/api/me",
        Some(json!({"name": " Ace of Spades "})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["account"]["name"], "Ace of Spades");
    for bad in ["", "   ", "two\nlines"] {
        let (status, body) = call(
            &rig,
            Some(&ace),
            Method::PATCH,
            "/api/me",
            Some(json!({"name": bad})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad:?}");
        assert_eq!(body["code"], "BadRequest");
    }
    let (status, _) = call(
        &rig,
        None,
        Method::PATCH,
        "/api/me",
        Some(json!({"name": "X"})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn the_last_sign_in_cannot_be_taken_off() {
    let rig = rig();
    let ace = rig.member("Ace", "north", Role::Pilot);
    let path = "/api/me/sign-ins/discord/subject-of-Ace";
    let (status, body) = call(&rig, Some(&ace), Method::DELETE, path, None).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(body["message"].as_str().unwrap().contains("at least one"));
    rig.state
        .accounts
        .add_sign_in(
            &ace.id,
            &NewSignIn {
                provider: "google",
                subject: "g-1",
                label: "ace@x",
            },
            now_ms(),
        )
        .unwrap();
    let (status, me) = call(&rig, Some(&ace), Method::DELETE, path, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["account"]["sign_ins"].as_array().unwrap().len(), 1);
    assert_eq!(me["account"]["sign_ins"][0]["provider"], "google");
    // Another account's sign-in is not this one's to take off.
    let bee = rig.member("Bee", "north", Role::Pilot);
    let (status, _) = call(
        &rig,
        Some(&ace),
        Method::DELETE,
        "/api/me/sign-ins/discord/subject-of-Bee",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(rig.state.accounts.sign_ins(&bee.id).unwrap().len(), 1);
}

// ── Signing out ─────────────────────────────────────────────────────────────

#[tokio::test]
async fn signing_out_ends_the_session_and_clears_the_cookie() {
    let rig = rig();
    let ace = rig.member("Ace", "north", Role::Pilot);
    let other_device = rig.state.accounts.new_session(&ace.id, now_ms()).unwrap();
    let ((status, me), cookies) = call_with(
        &rig,
        Some(&ace.session),
        Method::POST,
        "/api/sign-out",
        None,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me, json!({}));
    assert_eq!(cookies.len(), 1);
    assert!(
        cookies[0].starts_with(&format!("{SESSION_COOKIE}=;")),
        "{cookies:?}"
    );
    assert!(cookies[0].contains("Max-Age=0"));

    let (_, me) = call(&rig, Some(&ace), Method::GET, "/api/me", None).await;
    assert_eq!(me, json!({}), "the old cookie is no longer a session");
    // Only this browser was signed out.
    let ((_, me), _) =
        call_with(&rig, Some(&other_device), Method::GET, "/api/me", None, &[]).await;
    assert_eq!(me["account"]["name"], "Ace");
    // Signing out when not signed in is fine.
    let (status, _) = call(&rig, None, Method::POST, "/api/sign-out", None).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn the_cookie_is_hidden_from_scripts_and_marked_secure_over_https() {
    let plain = rig();
    let cookie = gridfpv_serverd::people::session_cookie(&plain.state, &Default::default(), "abc");
    let cookie = cookie.to_str().unwrap();
    assert!(cookie.starts_with(&format!("{SESSION_COOKIE}=abc;")));
    for part in ["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=2592000"] {
        assert!(cookie.contains(part), "{cookie} lacks {part}");
    }
    assert!(
        !cookie.contains("Secure"),
        "no HTTPS, so not marked for HTTPS only"
    );

    // Set to be reached over HTTPS.
    let https = rig_at(Some("https://grid.example.org/"));
    let cookie = gridfpv_serverd::people::session_cookie(&https.state, &Default::default(), "abc");
    assert!(cookie.to_str().unwrap().contains("; Secure"));
    // Or told so by the web server in front.
    let mut headers = axum::http::HeaderMap::new();
    headers.insert("x-forwarded-proto", "https".parse().unwrap());
    let cookie = gridfpv_serverd::people::session_cookie(&plain.state, &headers, "abc");
    assert!(cookie.to_str().unwrap().contains("; Secure"));
    // Set to plain http wins over what a header claims.
    let http = rig_at(Some("http://localhost:8470"));
    let cookie = gridfpv_serverd::people::session_cookie(&http.state, &headers, "abc");
    assert!(!cookie.to_str().unwrap().contains("Secure"));
}

// ── Invites ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn anyone_can_see_what_a_link_is_for_and_looking_does_not_use_it() {
    let rig = rig();
    let boss = rig.member("Boss", "north", Role::Director);
    let (status, made) = call(
        &rig,
        Some(&boss),
        Method::POST,
        "/api/clubs/north/invites",
        Some(json!({
            "kind": "Group", "label": "Club Discord", "max_uses": 20, "days": 7
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let secret = made["secret"].as_str().unwrap().to_owned();
    assert!(secret.starts_with("gfi_"));
    assert_eq!(made["invite"]["kind"], "Group");
    assert_eq!(made["invite"]["role"], "Pilot");
    assert_eq!(
        made["invite"]["club"],
        json!({"id": "north", "name": "North FPV"})
    );
    assert_eq!(made["invite"]["works"], true);

    for _ in 0..3 {
        let (status, seen) = call(
            &rig,
            None,
            Method::GET,
            &format!("/api/invites/{secret}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(seen["uses"], 0);
        assert_eq!(seen["label"], "Club Discord");
        assert!(
            !seen.to_string().contains(&secret),
            "the link is not echoed back"
        );
    }
    for wrong in ["gfi_nope", "nope", made["invite"]["id"].as_str().unwrap()] {
        let (status, body) = call(
            &rig,
            None,
            Method::GET,
            &format!("/api/invites/{wrong}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{wrong}");
        assert_eq!(body["code"], "UnknownScope");
    }
}

#[tokio::test]
async fn the_link_of_an_invite_is_given_once_and_never_listed() {
    let rig = rig();
    let boss = rig.member("Boss", "north", Role::Director);
    let (_, made) = call(
        &rig,
        Some(&boss),
        Method::POST,
        "/api/clubs/north/invites",
        Some(json!({
            "kind": "Personal", "label": "Ace", "role": "Approver"
        })),
    )
    .await;
    let secret = made["secret"].as_str().unwrap();
    let (status, list) = call(
        &rig,
        Some(&boss),
        Method::GET,
        "/api/clubs/north/invites",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let text = list.to_string();
    assert!(
        !text.contains(secret) && !text.contains(&secret[4..]),
        "{text}"
    );
    // Both are there: the one Boss joined with, and the new one.
    assert_eq!(list.as_array().unwrap().len(), 2);
    let new = list
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["label"] == "Ace")
        .unwrap();
    assert_eq!(
        (
            new["kind"].as_str(),
            new["role"].as_str(),
            new["max_uses"].as_u64()
        ),
        (Some("Personal"), Some("Approver"), Some(1))
    );
}

#[tokio::test]
async fn only_a_director_of_that_club_or_an_owner_makes_sees_and_takes_back_its_invites() {
    let rig = rig();
    let north_boss = rig.member("North boss", "north", Role::Director);
    let north_approver = rig.member("Approver", "north", Role::Approver);
    let north_pilot = rig.member("Pilot", "north", Role::Pilot);
    let south_boss = rig.member("South boss", "south", Role::Director);
    let owner = rig.owner("Owner");
    let body = json!({"kind": "Personal", "label": "Someone"});

    let (_, made) = call(
        &rig,
        Some(&north_boss),
        Method::POST,
        "/api/clubs/north/invites",
        Some(body.clone()),
    )
    .await;
    let id = made["invite"]["id"].as_str().unwrap().to_owned();

    for (who, name) in [
        (&north_approver, "approver"),
        (&north_pilot, "pilot"),
        (&south_boss, "another club's director"),
    ] {
        for (method, path, send) in [
            (
                Method::POST,
                "/api/clubs/north/invites".to_owned(),
                Some(body.clone()),
            ),
            (Method::GET, "/api/clubs/north/invites".to_owned(), None),
            (
                Method::DELETE,
                format!("/api/clubs/north/invites/{id}"),
                None,
            ),
        ] {
            let (status, answer) = call(&rig, Some(who), method.clone(), &path, send).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{name}: {method} {path}");
            assert_eq!(answer["code"], "Forbidden");
        }
    }
    // Not signed in at all.
    let (status, _) = call(
        &rig,
        None,
        Method::POST,
        "/api/clubs/north/invites",
        Some(body.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = call(&rig, None, Method::GET, "/api/clubs/north/invites", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    // Nothing was taken back by those who may not.
    assert!(
        rig.state
            .accounts
            .invites_of(&club("north"))
            .unwrap()
            .iter()
            .find(|i| i.id == id)
            .unwrap()
            .revoked_at
            .is_none()
    );

    // An owner may, in any club.
    let (status, _) = call(
        &rig,
        Some(&owner),
        Method::POST,
        "/api/clubs/south/invites",
        Some(body.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = call(
        &rig,
        Some(&owner),
        Method::DELETE,
        &format!("/api/clubs/north/invites/{id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(
        &rig,
        Some(&owner),
        Method::DELETE,
        &format!("/api/clubs/north/invites/{id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "already taken back");
}

#[tokio::test]
async fn a_director_cannot_take_back_another_clubs_invite_through_their_own_club() {
    let rig = rig();
    let north_boss = rig.member("North boss", "north", Role::Director);
    let south_boss = rig.member("South boss", "south", Role::Director);
    let (_, made) = call(
        &rig,
        Some(&south_boss),
        Method::POST,
        "/api/clubs/south/invites",
        Some(json!({"kind": "Personal", "label": "X"})),
    )
    .await;
    let id = made["invite"]["id"].as_str().unwrap();
    // The id is real, but it is not one of north's.
    let (status, _) = call(
        &rig,
        Some(&north_boss),
        Method::DELETE,
        &format!("/api/clubs/north/invites/{id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(
        rig.state
            .accounts
            .peek_invite(made["secret"].as_str().unwrap(), now_ms())
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn an_invite_that_is_asked_for_wrongly_is_refused_and_not_made() {
    let rig = rig();
    let boss = rig.member("Boss", "north", Role::Director);
    let before = rig.state.accounts.all_invites().unwrap().len();
    for (bad, word) in [
        (json!({"kind": "Owner", "label": "Sneaky"}), "owner"),
        (
            json!({"kind": "Group", "label": "No limit", "days": 7}),
            "1 to 500",
        ),
        (
            json!({"kind": "Group", "label": "Too many", "max_uses": 501, "days": 7}),
            "1 to 500",
        ),
        (
            json!({"kind": "Group", "label": "No end", "max_uses": 10}),
            "1 to 90",
        ),
        (
            json!({"kind": "Group", "label": "Too long", "max_uses": 10, "days": 91}),
            "1 to 90",
        ),
        (
            json!({"kind": "Group", "label": "Directors for all", "max_uses": 10, "days": 7, "role": "Director"}),
            "pilot",
        ),
        (json!({"kind": "Personal", "label": "   "}), "label"),
    ] {
        let (status, body) = call(
            &rig,
            Some(&boss),
            Method::POST,
            "/api/clubs/north/invites",
            Some(bad.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
        assert!(
            body["message"]
                .as_str()
                .unwrap()
                .to_lowercase()
                .contains(word),
            "{bad}: {body}"
        );
    }
    assert_eq!(rig.state.accounts.all_invites().unwrap().len(), before);
    // A club that is not there. A director of north is not told whether it exists.
    let (status, _) = call(
        &rig,
        Some(&boss),
        Method::POST,
        "/api/clubs/nowhere/invites",
        Some(json!({"kind": "Personal", "label": "X"})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let owner = rig.owner("Owner");
    let (status, _) = call(
        &rig,
        Some(&owner),
        Method::POST,
        "/api/clubs/nowhere/invites",
        Some(json!({"kind": "Personal", "label": "X"})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn using_a_link_needs_an_account_and_a_link_that_works() {
    let rig = rig();
    let boss = rig.member("Boss", "north", Role::Director);
    let ace = rig.member("Ace", "south", Role::Pilot);
    let (_, made) = call(
        &rig,
        Some(&boss),
        Method::POST,
        "/api/clubs/north/invites",
        Some(json!({"kind": "Personal", "label": "Ace", "role": "Director"})),
    )
    .await;
    let secret = made["secret"].as_str().unwrap();
    let path = format!("/api/invites/{secret}/accept");

    let (status, _) = call(&rig, None, Method::POST, &path, None).await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "there is no account to give it to"
    );
    assert_eq!(
        rig.state
            .accounts
            .peek_invite(secret, now_ms())
            .unwrap()
            .unwrap()
            .uses,
        0
    );

    let (status, me) = call(&rig, Some(&ace), Method::POST, &path, None).await;
    assert_eq!(status, StatusCode::OK);
    let clubs = me["account"]["clubs"].as_array().unwrap();
    assert!(
        clubs
            .iter()
            .any(|c| c["club"]["id"] == "north" && c["role"] == "Director")
    );
    // It worked once.
    let (status, _) = call(&rig, Some(&boss), Method::POST, &path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_group_link_stops_working_when_it_is_used_up_or_past_its_end() {
    let rig = rig();
    let now = now_ms();
    // `made` is when the link was made: one that has ended was made before its end.
    let group = |max_uses: u32, expires_at: i64, made: i64| -> String {
        rig.state
            .accounts
            .new_invite(
                NewInvite {
                    kind: InviteKind::Group {
                        club: club("north"),
                    },
                    label: "Club night".into(),
                    max_uses,
                    expires_at: Some(expires_at),
                },
                None,
                made,
            )
            .unwrap()
            .1
    };
    let in_north = |me: &Value| {
        me["account"]["clubs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["club"]["id"] == "north")
    };
    let people: Vec<Person> = ["Ace", "Bee", "Cat"]
        .iter()
        .map(|name| rig.member(name, "south", Role::Pilot))
        .collect();

    // Good for two people. Both get in as pilots, and nothing more than that.
    let two = group(2, now + 86_400_000, now);
    let path = format!("/api/invites/{two}/accept");
    for person in &people[..2] {
        let (status, me) = call(&rig, Some(person), Method::POST, &path, None).await;
        assert_eq!(status, StatusCode::OK, "{me}");
        assert!(
            me["account"]["clubs"]
                .as_array()
                .unwrap()
                .iter()
                .any(|c| c["club"]["id"] == "north" && c["role"] == "Pilot"),
            "{me}"
        );
    }
    // The third person is turned away, and is in no new club.
    let (status, _) = call(&rig, Some(&people[2]), Method::POST, &path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, me) = call(&rig, Some(&people[2]), Method::GET, "/api/me", None).await;
    assert!(!in_north(&me), "{me}");
    // The link's own page says it does not work, to anyone.
    let (status, _) = call(
        &rig,
        None,
        Method::GET,
        &format!("/api/invites/{two}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // One that ended a moment ago, with uses left.
    let ended = group(10, now - 1, now - 86_400_000);
    let (status, _) = call(
        &rig,
        Some(&people[2]),
        Method::POST,
        &format!("/api/invites/{ended}/accept"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = call(
        &rig,
        None,
        Method::GET,
        &format!("/api/invites/{ended}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, me) = call(&rig, Some(&people[2]), Method::GET, "/api/me", None).await;
    assert!(!in_north(&me), "{me}");
}

#[tokio::test]
async fn a_sign_in_that_has_run_out_opens_nothing() {
    let rig = rig();
    let boss = rig.member("Boss", "north", Role::Director);
    let now = now_ms();
    let old = rig
        .state
        .accounts
        .new_session(
            &boss.id,
            now - gridfpv_serverd::accounts::SESSION_MS - 1_000,
        )
        .unwrap();
    let nearly = rig
        .state
        .accounts
        .new_session(
            &boss.id,
            now - gridfpv_serverd::accounts::SESSION_MS + 60_000,
        )
        .unwrap();

    // The one that ran out is nobody: the page shows it as signed out, and what needs
    // an account or a role is refused.
    let ((status, me), _) = call_with(&rig, Some(&old), Method::GET, "/api/me", None, &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert!(me["account"].is_null(), "{me}");
    for (method, path, body) in [
        (Method::GET, "/api/clubs/north/members", None),
        (Method::GET, "/api/clubs/north/tokens", None),
        (
            Method::PATCH,
            "/api/me",
            Some(json!({"name": "Taken Over"})),
        ),
        (
            Method::POST,
            "/api/clubs/north/invites",
            Some(json!({"kind": "Personal", "label": "x", "role": "Director"})),
        ),
    ] {
        let ((status, _), _) = call_with(&rig, Some(&old), method.clone(), path, body, &[]).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {path}");
    }
    // One with a minute left still works, and so does the person's newest one.
    for session in [nearly.as_str(), boss.session.as_str()] {
        let ((status, me), _) =
            call_with(&rig, Some(session), Method::GET, "/api/me", None, &[]).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(me["account"]["name"], "Boss", "{me}");
        let ((status, _), _) = call_with(
            &rig,
            Some(session),
            Method::GET,
            "/api/clubs/north/members",
            None,
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }
}

// ── Members and roles ───────────────────────────────────────────────────────

#[tokio::test]
async fn a_director_sees_and_changes_the_members_of_their_own_club_only() {
    let rig = rig();
    let boss = rig.member("Boss", "north", Role::Director);
    let ace = rig.member("Ace", "north", Role::Pilot);
    let south_boss = rig.member("South boss", "south", Role::Director);
    let south_pilot = rig.member("Southerner", "south", Role::Pilot);

    let (status, list) = call(
        &rig,
        Some(&boss),
        Method::GET,
        "/api/clubs/north/members",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        list,
        json!([
            {"id": ace.id.0, "name": "Ace", "role": "Pilot"},
            {"id": boss.id.0, "name": "Boss", "role": "Director"}
        ])
    );

    let path = format!("/api/clubs/north/members/{}", ace.id.0);
    let (status, _) = call(
        &rig,
        Some(&boss),
        Method::PUT,
        &path,
        Some(json!({"role": "Approver"})),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        rig.state
            .accounts
            .standing(&ace.id)
            .unwrap()
            .unwrap()
            .role_in(&club("north")),
        Some(Role::Approver)
    );

    // Not in the other club: neither to look, nor to change, nor to remove.
    let theirs = format!("/api/clubs/south/members/{}", south_pilot.id.0);
    for (method, path, body) in [
        (Method::GET, "/api/clubs/south/members".to_owned(), None),
        (
            Method::PUT,
            theirs.clone(),
            Some(json!({"role": "Director"})),
        ),
        (Method::DELETE, theirs.clone(), None),
    ] {
        let (status, _) = call(&rig, Some(&boss), method.clone(), &path, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
    }
    assert_eq!(
        rig.state
            .accounts
            .standing(&south_pilot.id)
            .unwrap()
            .unwrap()
            .role_in(&club("south")),
        Some(Role::Pilot)
    );

    // A member who is not a director cannot, even on themselves.
    let (status, _) = call(
        &rig,
        Some(&ace),
        Method::PUT,
        &path,
        Some(json!({"role": "Director"})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = call(
        &rig,
        Some(&ace),
        Method::GET,
        "/api/clubs/north/members",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = call(&rig, None, Method::GET, "/api/clubs/north/members", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let _ = south_boss;
}

#[tokio::test]
async fn a_member_of_another_club_cannot_be_given_a_role_here_by_their_id() {
    let rig = rig();
    let boss = rig.member("Boss", "north", Role::Director);
    let southerner = rig.member("Southerner", "south", Role::Pilot);
    // Boss knows the id, but the person is not a member of north. A role is not handed to
    // someone who never joined: they join by invite.
    let path = format!("/api/clubs/north/members/{}", southerner.id.0);
    let (status, _) = call(
        &rig,
        Some(&boss),
        Method::PUT,
        &path,
        Some(json!({"role": "Director"})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        rig.state
            .accounts
            .standing(&southerner.id)
            .unwrap()
            .unwrap()
            .role_in(&club("north")),
        None
    );
    let (status, _) = call(
        &rig,
        Some(&boss),
        Method::PUT,
        "/api/clubs/north/members/acct_nobody",
        Some(json!({"role": "Pilot"})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn the_last_director_cannot_be_demoted_or_removed_even_by_an_owner() {
    let rig = rig();
    let boss = rig.member("Boss", "north", Role::Director);
    let owner = rig.owner("Owner");
    let path = format!("/api/clubs/north/members/{}", boss.id.0);
    for who in [&boss, &owner] {
        let (status, body) = call(
            &rig,
            Some(who),
            Method::PUT,
            &path,
            Some(json!({"role": "Pilot"})),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(
            body["message"]
                .as_str()
                .unwrap()
                .contains("at least one director")
        );
        let (status, _) = call(&rig, Some(who), Method::DELETE, &path, None).await;
        assert_eq!(status, StatusCode::CONFLICT);
    }
    // With a second director, the first may be removed, and loses the right at once.
    let second = rig.member("Second", "north", Role::Director);
    let (status, _) = call(&rig, Some(&second), Method::DELETE, &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(
        &rig,
        Some(&boss),
        Method::GET,
        "/api/clubs/north/members",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // Their account is still there.
    let (_, me) = call(&rig, Some(&boss), Method::GET, "/api/me", None).await;
    assert_eq!(me["account"]["name"], "Boss");
    assert_eq!(me["account"]["clubs"], json!([]));
}

#[tokio::test]
async fn a_role_that_is_not_a_role_is_refused() {
    let rig = rig();
    let boss = rig.member("Boss", "north", Role::Director);
    let ace = rig.member("Ace", "north", Role::Pilot);
    let path = format!("/api/clubs/north/members/{}", ace.id.0);
    for bad in [
        json!({"role": "Owner"}),
        json!({"role": "director"}),
        json!({}),
        json!({"role": 3}),
    ] {
        let (status, _) = call(&rig, Some(&boss), Method::PUT, &path, Some(bad.clone())).await;
        assert!(status.is_client_error(), "{bad}: {status}");
    }
    assert_eq!(
        rig.state
            .accounts
            .standing(&ace.id)
            .unwrap()
            .unwrap()
            .role_in(&club("north")),
        Some(Role::Pilot)
    );
}

// ── A request another site makes ────────────────────────────────────────────

#[tokio::test]
async fn a_change_asked_for_by_another_website_is_refused_whoever_is_signed_in() {
    let rig = rig();
    let boss = rig.member("Boss", "north", Role::Director);
    let ace = rig.member("Ace", "north", Role::Pilot);
    let path = format!("/api/clubs/north/members/{}", ace.id.0);
    for origin in [
        "https://evil.example",
        "https://grid.example.org.evil.example",
        "http://localhost:3000",
        "null",
    ] {
        let ((status, body), _) = call_with(
            &rig,
            Some(&boss.session),
            Method::PUT,
            &path,
            Some(json!({"role": "Director"})),
            &[("origin", origin)],
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{origin}");
        assert_eq!(body["code"], "Forbidden");
        let ((status, _), _) = call_with(
            &rig,
            Some(&boss.session),
            Method::POST,
            "/api/sign-out",
            None,
            &[("origin", origin)],
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{origin}: even signing out");
    }
    assert_eq!(
        rig.state
            .accounts
            .standing(&ace.id)
            .unwrap()
            .unwrap()
            .role_in(&club("north")),
        Some(Role::Pilot)
    );

    // The server's own page may, whichever scheme the proxy in front spoke.
    for origin in [
        "https://grid.example.org",
        "http://grid.example.org",
        "https://GRID.example.org",
    ] {
        let ((status, _), _) = call_with(
            &rig,
            Some(&boss.session),
            Method::PUT,
            &path,
            Some(json!({"role": "Pilot"})),
            &[("origin", origin)],
        )
        .await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{origin}");
    }
    // Reading is not a change: another site can ask, and the browser will not let it read.
    let ((status, _), _) = call_with(
        &rig,
        Some(&boss.session),
        Method::GET,
        "/api/me",
        None,
        &[("origin", "https://evil.example")],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn the_address_the_server_is_set_to_is_its_own_site_too() {
    // Behind a proxy that passes another Host on, the set address is what counts.
    let rig = rig_at(Some("https://races.example.net"));
    let boss = rig.member("Boss", "north", Role::Director);
    let ((status, _), _) = call_with(
        &rig,
        Some(&boss.session),
        Method::POST,
        "/api/clubs/north/invites",
        Some(json!({"kind": "Personal", "label": "X"})),
        &[("origin", "https://races.example.net")],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let ((status, _), _) = call_with(
        &rig,
        Some(&boss.session),
        Method::POST,
        "/api/clubs/north/invites",
        Some(json!({"kind": "Personal", "label": "X"})),
        &[("origin", "https://races.example.net.evil.example")],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_director_pushing_with_a_link_token_is_not_stopped_by_the_site_check() {
    // The push routes are a program's, not a page's: no cookie, no Origin.
    let rig = rig();
    let token = rig
        .state
        .book
        .new_token(&club("north"), "laptop")
        .unwrap()
        .1;
    let request = Request::builder()
        .method(Method::PUT)
        .uri("/push/events/e")
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(
            r#"{"meta":{"id":"e","name":"E","created_at":1,"persistent":true}}"#,
        ))
        .unwrap();
    assert_eq!(
        rig.app.clone().oneshot(request).await.unwrap().status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn a_session_is_not_a_link_token_and_a_link_token_is_not_a_session() {
    let rig = rig();
    let owner = rig.owner("Owner");
    let token = rig
        .state
        .book
        .new_token(&club("north"), "laptop")
        .unwrap()
        .1;
    // The owner's session does not push.
    let request = Request::builder()
        .uri("/push/hello")
        .header("authorization", format!("Bearer {}", owner.session))
        .header(
            header::COOKIE,
            format!("{SESSION_COOKIE}={}", owner.session),
        )
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        rig.app.clone().oneshot(request).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    // A link token signs nobody in.
    let ((_, me), _) = call_with(&rig, Some(&token), Method::GET, "/api/me", None, &[]).await;
    assert_eq!(me, json!({}));
}

// ── The primary club: where the front page opens (§13.2) ────────────────────

impl Rig {
    /// Put someone who has an account into another club too.
    async fn also_joins(&self, who: &Person, club_id: &str, role: Role) {
        let (_, link) = self
            .state
            .accounts
            .new_invite(
                NewInvite {
                    kind: InviteKind::Personal {
                        club: club(club_id),
                        role,
                        pilot: None,
                    },
                    label: "again".into(),
                    max_uses: 1,
                    expires_at: None,
                },
                None,
                now_ms(),
            )
            .unwrap();
        let (status, _) = call(
            self,
            Some(who),
            Method::POST,
            &format!("/api/invites/{link}/accept"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }
}

async fn primary(rig: &Rig, who: &Person) -> Value {
    call(rig, Some(who), Method::GET, "/api/me", None).await.1["account"]["primary"].clone()
}

async fn pick(rig: &Rig, who: Option<&Person>, club_id: &str) -> (StatusCode, Value) {
    call(
        rig,
        who,
        Method::PUT,
        "/api/me/primary-club",
        Some(json!({"club": club_id})),
    )
    .await
}

#[tokio::test]
async fn the_primary_club_is_the_first_one_joined_until_another_is_marked() {
    let rig = rig();
    // South first, though North sorts before it.
    let ace = rig.member("Ace", "south", Role::Pilot);
    assert_eq!(primary(&rig, &ace).await, "south");
    rig.also_joins(&ace, "north", Role::Director).await;
    assert_eq!(
        primary(&rig, &ace).await,
        "south",
        "joining another changes nothing"
    );

    let (status, me) = pick(&rig, Some(&ace), "north").await;
    assert_eq!(status, StatusCode::OK, "{me}");
    assert_eq!(me["account"]["primary"], "north");
    assert_eq!(primary(&rig, &ace).await, "north");
    // It is the account's own: nobody else's changes.
    let bee = rig.member("Bee", "south", Role::Pilot);
    assert_eq!(primary(&rig, &bee).await, "south");
    // Marking it again, or back, is fine.
    assert_eq!(pick(&rig, Some(&ace), "north").await.0, StatusCode::OK);
    assert_eq!(pick(&rig, Some(&ace), "south").await.0, StatusCode::OK);
    assert_eq!(primary(&rig, &ace).await, "south");
}

#[tokio::test]
async fn only_a_club_the_account_is_in_can_be_marked_and_the_answer_tells_nothing_else() {
    let rig = rig();
    let ace = rig.member("Ace", "north", Role::Pilot);
    assert_eq!(pick(&rig, None, "north").await.0, StatusCode::UNAUTHORIZED);
    let mut said = Vec::new();
    // A club Ace is not in, and one that is not there, are refused in the same words.
    for wrong in ["south", "nowhere", "", "../north"] {
        let (status, body) = pick(&rig, Some(&ace), wrong).await;
        assert_eq!(status, StatusCode::CONFLICT, "{wrong:?}");
        said.push(body["message"].as_str().unwrap().to_owned());
    }
    assert!(said.iter().all(|words| words == &said[0]), "{said:?}");
    assert_eq!(primary(&rig, &ace).await, "north");
}

#[tokio::test]
async fn someone_in_no_club_has_no_primary_club_and_an_owner_may_mark_any() {
    let rig = rig();
    let oz = rig.owner("Oz");
    assert_eq!(primary(&rig, &oz).await, Value::Null);
    let (status, me) = pick(&rig, Some(&oz), "south").await;
    assert_eq!(status, StatusCode::OK, "{me}");
    assert_eq!(primary(&rig, &oz).await, "south");
    assert_eq!(
        pick(&rig, Some(&oz), "nowhere").await.0,
        StatusCode::CONFLICT
    );
}

#[tokio::test]
async fn a_primary_club_that_is_archived_or_left_gives_way_to_the_next_one_and_comes_back() {
    let rig = rig();
    let ace = rig.member("Ace", "north", Role::Pilot);
    let dee = rig.member("Dee", "south", Role::Director);
    rig.also_joins(&ace, "south", Role::Pilot).await;
    assert_eq!(pick(&rig, Some(&ace), "south").await.0, StatusCode::OK);

    // South is archived: the front page opens on North, and South cannot be marked.
    rig.state.book.archive_club(&club("south"), true).unwrap();
    assert_eq!(primary(&rig, &ace).await, "north");
    assert_eq!(
        pick(&rig, Some(&ace), "south").await.0,
        StatusCode::CONFLICT
    );
    // Dee has no other club.
    assert_eq!(primary(&rig, &dee).await, Value::Null);
    // Brought back, the mark Ace made holds again.
    rig.state.book.archive_club(&club("south"), false).unwrap();
    assert_eq!(primary(&rig, &ace).await, "south");
    assert_eq!(primary(&rig, &dee).await, "south");

    // Removed from South: it is no longer Ace's to open on.
    let (status, _) = call(
        &rig,
        Some(&dee),
        Method::DELETE,
        &format!("/api/clubs/south/members/{}", ace.id.0),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(primary(&rig, &ace).await, "north");
}

// ── The pilot profile (§13.7) ───────────────────────────────────────────────

async fn profile_of(rig: &Rig, who: &Person) -> Value {
    call(rig, Some(who), Method::GET, "/api/me", None).await.1["account"]["profile"].clone()
}

async fn set_profile(rig: &Rig, who: Option<&Person>, profile: Value) -> (StatusCode, Value) {
    call(rig, who, Method::PUT, "/api/me/profile", Some(profile)).await
}

#[tokio::test]
async fn a_pilot_fills_in_their_own_profile_and_it_is_tidied() {
    let rig = rig();
    let ace = rig.member("Ace", "north", Role::Pilot);
    let bee = rig.member("Bee", "north", Role::Pilot);
    // Nothing is filled in to start with.
    assert_eq!(profile_of(&rig, &ace).await, json!({}));

    let (status, me) = set_profile(
        &rig,
        Some(&ace),
        json!({
            "callsign": "  AceOfSpades ",
            "color": " #ff8800 ",
            "multigp_id": " 12345 ",
            "velocidrone_id": "ace.fpv"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{me}");
    let kept = json!({
        "callsign": "AceOfSpades",
        "color": "#FF8800",
        "multigp_id": "12345",
        "velocidrone_id": "ace.fpv"
    });
    assert_eq!(me["account"]["profile"], kept);
    assert_eq!(profile_of(&rig, &ace).await, kept);
    // The account's own name is another thing, and is not changed by it.
    assert_eq!(me["account"]["name"], "Ace");
    // It is Ace's alone.
    assert_eq!(profile_of(&rig, &bee).await, json!({}));

    // The whole profile is set each time: a part left out, empty or `null` is cleared.
    let (status, me) = set_profile(
        &rig,
        Some(&ace),
        json!({"callsign": "Ace", "color": "", "multigp_id": null, "velocidrone_id": "   "}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["account"]["profile"], json!({"callsign": "Ace"}));
    let (status, me) = set_profile(&rig, Some(&ace), json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["account"]["profile"], json!({}));

    // It is still there after the server is started again on the same data.
    set_profile(&rig, Some(&ace), json!({"multigp_id": "777"})).await;
    let again = AppState::open(rig._dir.path()).unwrap();
    assert_eq!(
        again
            .accounts
            .profile(&ace.id)
            .unwrap()
            .multigp_id
            .as_deref(),
        Some("777")
    );

    let (status, _) = set_profile(&rig, None, json!({"callsign": "X"})).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_profile_that_is_not_right_is_refused_and_nothing_of_it_is_kept() {
    let rig = rig();
    let ace = rig.member("Ace", "north", Role::Pilot);
    let good = json!({"callsign": "Ace", "color": "#00FF00", "multigp_id": "1"});
    set_profile(&rig, Some(&ace), good.clone()).await;

    let long = "x".repeat(41);
    for (bad, word) in [
        (json!({"callsign": long}), "callsign"),
        (json!({"callsign": "two\nlines"}), "callsign"),
        (json!({"color": "red"}), "colour"),
        (json!({"color": "#12345"}), "colour"),
        (json!({"color": "#1234567"}), "colour"),
        (json!({"color": "#GGGGGG"}), "colour"),
        (json!({"color": "FF8800"}), "colour"),
        (json!({"multigp_id": long}), "MultiGP"),
        (json!({"multigp_id": "12 34"}), "MultiGP"),
        (json!({"velocidrone_id": long}), "Velocidrone"),
        (json!({"velocidrone_id": "a\tb"}), "Velocidrone"),
        // One bad part refuses the good ones beside it.
        (
            json!({"callsign": "Better", "color": "nope", "multigp_id": "2"}),
            "colour",
        ),
    ] {
        let (status, body) = set_profile(&rig, Some(&ace), bad.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
        assert!(
            body["message"].as_str().unwrap().contains(word),
            "{bad}: {body}"
        );
        assert_eq!(profile_of(&rig, &ace).await, good, "{bad}");
    }
    // Forty of any letter is as long as it gets.
    let (status, _) = set_profile(&rig, Some(&ace), json!({"callsign": "é".repeat(40)})).await;
    assert_eq!(status, StatusCode::OK);
    // Something that is not a profile at all is refused too.
    let (status, _) = set_profile(&rig, Some(&ace), json!({"callsign": 7})).await;
    assert!(status.is_client_error(), "{status}");
}

#[tokio::test]
async fn a_profile_goes_with_its_account_when_the_account_goes() {
    let rig = rig();
    let ace = rig.member("Ace", "north", Role::Pilot);
    set_profile(&rig, Some(&ace), json!({"callsign": "Ace"})).await;
    assert_eq!(rig.state.accounts.profiles().unwrap().len(), 1);
    // An account that is not there has no profile to set.
    let nobody = AccountId("acct_nobody".into());
    assert!(
        rig.state
            .accounts
            .set_profile(
                &nobody,
                serde_json::from_value(json!({"callsign": "X"})).unwrap()
            )
            .is_err()
    );
    assert!(rig.state.accounts.profile(&nobody).unwrap().is_empty());
    assert_eq!(rig.state.accounts.profiles().unwrap().len(), 1);
}

// ── Who may make an account (§13.7) ─────────────────────────────────────────

#[tokio::test]
async fn only_an_owner_says_whether_an_account_needs_an_invite() {
    let rig = rig();
    let owner = rig.owner("Oz");
    let director = rig.member("Dee", "north", Role::Director);
    let pilot = rig.member("Ace", "north", Role::Pilot);

    // A server starts by asking for an invite, and anyone may know.
    let (status, info) = call(&rig, None, Method::GET, "/api/server", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(info["open_sign_up"], false);

    let change = |open: bool| Some(json!({"open": open}));
    let (status, _) = call(&rig, None, Method::PUT, "/api/server/sign-up", change(true)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    for who in [&director, &pilot] {
        let (status, body) = call(
            &rig,
            Some(who),
            Method::PUT,
            "/api/server/sign-up",
            change(true),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(
            body["message"].as_str().unwrap().contains("owner"),
            "{body}"
        );
    }
    assert!(!rig.state.book.open_sign_up());

    let (status, info) = call(
        &rig,
        Some(&owner),
        Method::PUT,
        "/api/server/sign-up",
        change(true),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(info["open_sign_up"], true);
    let (_, info) = call(&rig, Some(&pilot), Method::GET, "/api/server", None).await;
    assert_eq!(info["open_sign_up"], true);
    // Kept: a server started again on the same data still has it on.
    assert!(AppState::open(rig._dir.path()).unwrap().book.open_sign_up());
    // The clubs in the same file were not touched by it.
    assert_eq!(rig.state.book.clubs().len(), 2);

    let (status, info) = call(
        &rig,
        Some(&owner),
        Method::PUT,
        "/api/server/sign-up",
        change(false),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(info["open_sign_up"], false);
    // Something that is not a yes or a no is refused.
    let (status, _) = call(
        &rig,
        Some(&owner),
        Method::PUT,
        "/api/server/sign-up",
        Some(json!({"open": "yes"})),
    )
    .await;
    assert!(status.is_client_error(), "{status}");
    assert!(!rig.state.book.open_sign_up());
}

// ── Who owns the server (§13.2) ─────────────────────────────────────────────

/// The accounts an owner is shown, as "name" or "name (owner)", in the order given.
async fn accounts_as(rig: &Rig, who: &Person) -> Vec<String> {
    let (status, all) = call(rig, Some(who), Method::GET, "/api/accounts", None).await;
    assert_eq!(status, StatusCode::OK, "{all}");
    all.as_array()
        .unwrap()
        .iter()
        .map(|a| {
            let name = a["name"].as_str().unwrap();
            if a["owner"] == json!(true) {
                format!("{name} (owner)")
            } else {
                name.to_owned()
            }
        })
        .collect()
}

async fn set_owner(rig: &Rig, by: &Person, whom: &Person, owner: bool) -> (StatusCode, Value) {
    call(
        rig,
        Some(by),
        Method::PUT,
        &format!("/api/accounts/{}/owner", whom.id.0),
        Some(json!({"owner": owner})),
    )
    .await
}

async fn is_owner(rig: &Rig, who: &Person) -> bool {
    let (_, me) = call(rig, Some(who), Method::GET, "/api/me", None).await;
    me["account"]["owner"] == json!(true)
}

/// Whether an account can do what only an owner can: read the email settings.
async fn can_run_the_server(rig: &Rig, who: &Person) -> bool {
    let (status, _) = call(rig, Some(who), Method::GET, "/api/server/email", None).await;
    status == StatusCode::OK
}

#[tokio::test]
async fn only_an_owner_sees_the_accounts_and_says_who_is_an_owner() {
    let rig = rig();
    let olive = rig.owner("Olive");
    let dee = rig.member("Dee", "north", Role::Director);
    let abe = rig.member("Abe", "north", Role::Approver);
    let pia = rig.member("Pia", "south", Role::Pilot);

    // Owners first, then by name. Each with the clubs it is in.
    assert_eq!(
        accounts_as(&rig, &olive).await,
        ["Olive (owner)", "Abe", "Dee", "Pia"]
    );
    let (_, all) = call(&rig, Some(&olive), Method::GET, "/api/accounts", None).await;
    assert_eq!(
        all[3],
        json!({"id": pia.id.0, "name": "Pia", "owner": false, "clubs": ["South FPV"]})
    );
    assert_eq!(all[0]["clubs"], json!([]));

    // Nobody else: not a director, an approver or a pilot, and not someone signed out.
    for who in [&dee, &abe, &pia] {
        let (status, said) = call(&rig, Some(who), Method::GET, "/api/accounts", None).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{said}");
        // Not for themselves, not for another, and not told whether an account is there.
        for whom in [who.id.0.as_str(), olive.id.0.as_str(), "no-such-account"] {
            for owner in [true, false] {
                let (status, said) = call(
                    &rig,
                    Some(who),
                    Method::PUT,
                    &format!("/api/accounts/{whom}/owner"),
                    Some(json!({"owner": owner})),
                )
                .await;
                assert_eq!(status, StatusCode::FORBIDDEN, "{whom}: {said}");
            }
        }
    }
    let (status, _) = call(&rig, None, Method::GET, "/api/accounts", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = call(
        &rig,
        None,
        Method::PUT,
        &format!("/api/accounts/{}/owner", pia.id.0),
        Some(json!({"owner": true})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    // Nothing changed.
    assert_eq!(
        accounts_as(&rig, &olive).await,
        ["Olive (owner)", "Abe", "Dee", "Pia"]
    );
    assert_eq!(rig.state.accounts.owner_count().unwrap(), 1);
}

#[tokio::test]
async fn an_owner_makes_another_owner_and_it_holds_at_once() {
    let rig = rig();
    let olive = rig.owner("Olive");
    let dee = rig.member("Dee", "north", Role::Director);
    assert!(!is_owner(&rig, &dee).await);
    assert!(!can_run_the_server(&rig, &dee).await);

    let (status, made) = set_owner(&rig, &olive, &dee, true).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    assert_eq!(
        made,
        json!({"id": dee.id.0, "name": "Dee", "owner": true, "clubs": ["North FPV"]})
    );
    // Dee did not sign in again: the session they had is an owner's now.
    assert!(is_owner(&rig, &dee).await);
    assert!(can_run_the_server(&rig, &dee).await);
    assert_eq!(
        accounts_as(&rig, &dee).await,
        ["Dee (owner)", "Olive (owner)"]
    );
    // And may do what an owner does in a club they are not in.
    let (status, _) = call(
        &rig,
        Some(&dee),
        Method::GET,
        "/api/clubs/south/members",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    // They are still North's director.
    let (_, me) = call(&rig, Some(&dee), Method::GET, "/api/me", None).await;
    assert_eq!(me["account"]["clubs"][0]["role"], "Director");

    // Said again, it is the same.
    let (status, again) = set_owner(&rig, &olive, &dee, true).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(again, made);
    assert_eq!(rig.state.accounts.owner_count().unwrap(), 2);
}

#[tokio::test]
async fn an_owner_is_removed_by_another_and_loses_it_at_once() {
    let rig = rig();
    let olive = rig.owner("Olive");
    let otto = rig.owner("Otto");
    let pia = rig.member("Pia", "north", Role::Pilot);
    // Otto is also a pilot of South.
    let (_, secret) = rig
        .state
        .accounts
        .new_invite(
            NewInvite {
                kind: InviteKind::Personal {
                    club: club("south"),
                    role: Role::Pilot,
                    pilot: None,
                },
                label: "Otto".into(),
                max_uses: 1,
                expires_at: None,
            },
            None,
            now_ms(),
        )
        .unwrap();
    rig.state
        .accounts
        .accept_invite(&secret, &otto.id, now_ms())
        .unwrap();
    assert!(can_run_the_server(&rig, &otto).await);

    let (status, done) = set_owner(&rig, &olive, &otto, false).await;
    assert_eq!(status, StatusCode::OK, "{done}");
    assert_eq!(done["owner"], false);
    // Otto's open session is no longer an owner's.
    assert!(!is_owner(&rig, &otto).await);
    assert!(!can_run_the_server(&rig, &otto).await);
    let (status, _) = call(&rig, Some(&otto), Method::GET, "/api/accounts", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // Otto cannot undo it, or take Olive down with them.
    assert_eq!(
        set_owner(&rig, &otto, &otto, true).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        set_owner(&rig, &otto, &olive, false).await.0,
        StatusCode::FORBIDDEN
    );
    // Otto is still signed in, with the account and the place in South they had.
    let (_, me) = call(&rig, Some(&otto), Method::GET, "/api/me", None).await;
    assert_eq!(me["account"]["name"], "Otto");
    assert_eq!(me["account"]["clubs"][0]["club"]["id"], "south");
    assert_eq!(me["account"]["clubs"][0]["role"], "Pilot");
    // But reaches nothing in a club they are not in.
    let (status, _) = call(
        &rig,
        Some(&otto),
        Method::GET,
        "/api/clubs/north/members",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    assert_eq!(
        accounts_as(&rig, &olive).await,
        ["Olive (owner)", "Otto", "Pia"]
    );
    // Taking it from someone who is not an owner changes nothing.
    let (status, same) = set_owner(&rig, &olive, &pia, false).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(same["owner"], false);
    // Olive can make Otto an owner again.
    assert_eq!(set_owner(&rig, &olive, &otto, true).await.0, StatusCode::OK);
    assert!(can_run_the_server(&rig, &otto).await);
}

#[tokio::test]
async fn an_owner_cannot_change_themselves_so_one_is_always_left() {
    let rig = rig();
    let olive = rig.owner("Olive");
    let otto = rig.owner("Otto");

    for owner in [false, true] {
        let (status, said) = set_owner(&rig, &olive, &olive, owner).await;
        assert_eq!(status, StatusCode::CONFLICT, "{said}");
        assert_eq!(
            said["message"],
            "You cannot change this for yourself. Another owner has to do it."
        );
    }
    assert!(is_owner(&rig, &olive).await);

    // Each of two owners removes the other at the same moment. One of them is left.
    let (a, b) = tokio::join!(
        set_owner(&rig, &olive, &otto, false),
        set_owner(&rig, &otto, &olive, false)
    );
    let mut done = [a.0, b.0];
    done.sort();
    assert_eq!(done, [StatusCode::OK, StatusCode::FORBIDDEN]);
    assert_eq!(rig.state.accounts.owner_count().unwrap(), 1);
    // The same in the store itself, where the two cannot be told apart by timing.
    let rig = self::rig();
    let (olive, otto) = (rig.owner("Olive"), rig.owner("Otto"));
    let accounts = &rig.state.accounts;
    assert!(accounts.set_owner_as(&olive.id, &otto.id, false).unwrap());
    assert!(!accounts.set_owner_as(&otto.id, &olive.id, false).unwrap());
    assert_eq!(accounts.owner_count().unwrap(), 1);

    // An account that is not there.
    let rig = self::rig();
    let olive = rig.owner("Olive");
    let (status, said) = call(
        &rig,
        Some(&olive),
        Method::PUT,
        "/api/accounts/no-such-account/owner",
        Some(json!({"owner": true})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{said}");
    assert_eq!(rig.state.accounts.owner_count().unwrap(), 1);
}
