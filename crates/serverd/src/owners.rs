//! Who owns the server (docs/primitives.md §13.2).
//!
//! An owner may do everything on the server, so who is one matters. Owners make and
//! unmake owners, on the page. Nobody else does.
//!
//! | route | who | what |
//! |-------|-----|------|
//! | `GET /api/accounts` | an owner | every account, and whether it is an owner |
//! | `PUT /api/accounts/{account}/owner` | an owner | make it an owner, or stop it being one |
//!
//! **An owner cannot change themselves.** Another owner does it. So there is always one
//! owner left, and nobody gives up the server by a slip.
//!
//! When no owner can sign in, the command line on the server makes one:
//! `gridfpv-server owner invite`, or `gridfpv-server owner add <id>`.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use gridfpv_server::error::ErrorCode;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::accounts::{AccountError, AccountId, Act, Standing};
use crate::app::AppState;
use crate::people::Signed;
use crate::push::ApiError;

/// An account on the server, as an owner is shown it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct ServerAccount {
    pub id: String,
    pub name: String,
    /// A server owner: may do anything in any club.
    pub owner: bool,
    /// The names of the clubs it is in, to tell two people of one name apart.
    pub clubs: Vec<String>,
}

/// Whether an account is to be an owner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct OwnerChange {
    pub owner: bool,
}

fn not_an_owner() -> ApiError {
    ApiError::new(
        StatusCode::FORBIDDEN,
        ErrorCode::Forbidden,
        "Only an owner of this server can do that.",
    )
}

fn owners_only(standing: &Standing) -> Result<(), ApiError> {
    if standing.may(Act::RunServer) {
        Ok(())
    } else {
        Err(not_an_owner())
    }
}

fn shown(state: &AppState, account: crate::accounts::Account) -> Result<ServerAccount, ApiError> {
    let standing = state.accounts.standing(&account.id)?;
    let mut clubs: Vec<String> = standing
        .iter()
        .flat_map(|standing| &standing.clubs)
        .filter_map(|m| state.book.club(&m.club))
        .map(|club| club.name)
        .collect();
    clubs.sort();
    Ok(ServerAccount {
        id: account.id.0,
        name: account.name,
        owner: standing.is_some_and(|standing| standing.owner),
        clubs,
    })
}

/// `GET /api/accounts`: owners first, then by name.
pub async fn get_accounts(
    State(state): State<AppState>,
    Signed(standing): Signed,
) -> Result<Json<Vec<ServerAccount>>, ApiError> {
    owners_only(&standing)?;
    let mut all = state
        .accounts
        .all_accounts()?
        .into_iter()
        .map(|account| shown(&state, account))
        .collect::<Result<Vec<_>, _>>()?;
    all.sort_by(|a, b| {
        b.owner
            .cmp(&a.owner)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(Json(all))
}

/// `PUT /api/accounts/{account}/owner`.
pub async fn put_owner(
    State(state): State<AppState>,
    Signed(standing): Signed,
    Path(account): Path<String>,
    Json(change): Json<OwnerChange>,
) -> Result<Json<ServerAccount>, ApiError> {
    // Someone who is not an owner is not told whether there is such an account.
    owners_only(&standing)?;
    let account = state
        .accounts
        .account(&AccountId(account))?
        .ok_or(AccountError::NoSuchAccount)?;
    if account.id == standing.account {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            ErrorCode::Refused,
            "You cannot change this for yourself. Another owner has to do it.",
        ));
    }
    if !state
        .accounts
        .set_owner_as(&standing.account, &account.id, change.owner)?
    {
        // They stopped being an owner since this request began.
        return Err(not_an_owner());
    }
    Ok(Json(shown(&state, account)?))
}
