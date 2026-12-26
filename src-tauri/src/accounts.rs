//! Accounts: who is signed in to Analyzer on this machine.
//!
//! An account is a profile and a password. The profile is kept in
//! `accounts.json` in the app's data folder, beside a slow hash of the
//! password. The password itself is never written down, and the hash never
//! leaves the backend.
//!
//! The session says which account is signed in. It lives in memory, and is
//! also written to the settings file when the user asked to stay signed in.

use std::num::NonZeroU32;
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};

/// How many rounds a password goes through before its hash is stored. One round is cheap, so
/// the count is what makes guessing passwords from a copy of the file slow.
const ROUNDS: u32 = if cfg!(test) { 1_000 } else { 600_000 };
const SALT_BYTES: usize = 16;
const HASH_BYTES: usize = 32;
/// How large a profile photo may be, as a data URL.
const AVATAR_LIMIT: usize = 512 * 1024;
const FILE: &str = "accounts.json";

pub const WRONG_CREDENTIALS: &str = "That email and password do not match an account on this Mac.";
const BAD_EMAIL: &str = "Enter an email address, like name@example.com.";

/// What the frontend is told about an account. The password's hash is not part of it.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Account {
    pub id: String,
    pub name: String,
    pub email: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub bio: String,
    /// Which of the avatar colours shows behind the initials.
    #[serde(default)]
    pub color: u8,
    /// A small photo, as a data URL.
    #[serde(default)]
    pub avatar: Option<String>,
    /// Seconds since the epoch.
    pub created_at: i64,
    pub last_seen: i64,
    pub password_changed_at: i64,
}

/// An account as it is kept on disk: the profile, and what is needed to check its password.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Stored {
    #[serde(flatten)]
    account: Account,
    /// Hex of a random value that makes two identical passwords hash differently.
    salt: String,
    /// Hex of the derived key.
    hash: String,
}

#[derive(Default, Serialize, Deserialize)]
struct AccountsFile {
    #[serde(default)]
    accounts: Vec<Stored>,
}

/// The signed-in account, and when it signed in.
#[derive(Clone, Debug, Serialize)]
pub struct Session {
    pub account: Account,
    pub since: i64,
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);

pub fn current() -> Option<Session> {
    SESSION.lock().unwrap().clone()
}

pub fn sign_in(account: Account) -> Session {
    let session = Session { account, since: now() };
    *SESSION.lock().unwrap() = Some(session.clone());
    session
}

pub fn sign_out() {
    *SESSION.lock().unwrap() = None;
}

/// Replaces the signed-in account's profile, as it is after an edit. The session goes on as it was.
pub fn refresh(account: Account) -> Option<Session> {
    let mut guard = SESSION.lock().unwrap();
    let session = guard.as_mut()?;
    session.account = account;
    Some(session.clone())
}

/// The account the settings file says was signed in when the app last closed, if it is still there.
pub fn remembered(settings: &serde_json::Value, dir: &Path) -> Option<Session> {
    let id = settings["session"]["account"].as_str()?;
    let since = settings["session"]["since"].as_i64().unwrap_or_else(now);
    let account = find(dir, id)?;
    Some(Session { account, since })
}

/// Takes up a remembered session at startup.
pub fn restore(session: Session) {
    *SESSION.lock().unwrap() = Some(session);
}

/// The profile as the user edited it. Every field is given, so nothing is left as it was by accident.
#[derive(Debug, Deserialize)]
pub struct Profile {
    pub name: String,
    pub email: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub bio: String,
    #[serde(default)]
    pub color: u8,
    #[serde(default)]
    pub avatar: Option<String>,
}

pub fn register(dir: &Path, name: &str, email: &str, password: &str) -> Result<Account, String> {
    let name = clean_name(name)?;
    let email = clean_email(email)?;
    clean_password(password)?;
    let mut accounts = read(dir);
    if accounts.iter().any(|a| a.account.email == email) {
        return Err("An account with this email already exists on this Mac.".to_string());
    }
    let mut salt = [0u8; SALT_BYTES];
    random(&mut salt)?;
    let time = now();
    let account = Account {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        email,
        role: String::new(),
        bio: String::new(),
        color: 0,
        avatar: None,
        created_at: time,
        last_seen: time,
        password_changed_at: time,
    };
    let hash = hash_password(password, &salt);
    accounts.push(Stored { account: account.clone(), salt: hex(&salt), hash: hex(&hash) });
    write(dir, &accounts)?;
    Ok(account)
}

pub fn login(dir: &Path, email: &str, password: &str) -> Result<Account, String> {
    // Anything that is not an email cannot be an account, and is answered as a wrong password.
    let email = clean_email(email).map_err(|_| WRONG_CREDENTIALS.to_string())?;
    let mut accounts = read(dir);
    let Some(index) = accounts.iter().position(|a| a.account.email == email) else {
        // The same work as a real check, so the time this takes does not say whether the email is known.
        let _ = hash_password(password, b"analyzer-no-such-account");
        return Err(WRONG_CREDENTIALS.to_string());
    };
    let stored = &mut accounts[index];
    if !password_matches(password, &stored.salt, &stored.hash) {
        return Err(WRONG_CREDENTIALS.to_string());
    }
    stored.account.last_seen = now();
    let account = stored.account.clone();
    write(dir, &accounts)?;
    Ok(account)
}

pub fn find(dir: &Path, id: &str) -> Option<Account> {
    read(dir).into_iter().find(|a| a.account.id == id).map(|a| a.account)
}

/// The account with this email, if there is one. The email is put in the form it is stored in.
pub fn find_by_email(dir: &Path, email: &str) -> Option<Account> {
    let email = clean_email(email).ok()?;
    read(dir).into_iter().find(|a| a.account.email == email).map(|a| a.account)
}

pub fn update_profile(dir: &Path, id: &str, profile: &Profile) -> Result<Account, String> {
    let name = clean_name(&profile.name)?;
    let email = clean_email(&profile.email)?;
    let role = profile.role.trim();
    if role.chars().count() > 80 {
        return Err("Keep the role to 80 characters or fewer.".to_string());
    }
    let bio = profile.bio.trim();
    if bio.chars().count() > 240 {
        return Err("Keep the description to 240 characters or fewer.".to_string());
    }
    let avatar = profile.avatar.as_deref().map(str::trim).filter(|a| !a.is_empty());
    if let Some(avatar) = avatar {
        if !avatar.starts_with("data:image/") || avatar.len() > AVATAR_LIMIT {
            return Err("That picture cannot be used as a profile photo.".to_string());
        }
    }
    let mut accounts = read(dir);
    if accounts.iter().any(|a| a.account.id != id && a.account.email == email) {
        return Err("Another account already uses this email.".to_string());
    }
    let stored = accounts.iter_mut().find(|a| a.account.id == id).ok_or("This account no longer exists.")?;
    stored.account.name = name;
    stored.account.email = email;
    stored.account.role = role.to_string();
    stored.account.bio = bio.to_string();
    stored.account.color = profile.color.min(5);
    stored.account.avatar = avatar.map(str::to_string);
    let account = stored.account.clone();
    write(dir, &accounts)?;
    Ok(account)
}

pub fn change_password(dir: &Path, id: &str, current: &str, next: &str) -> Result<(), String> {
    clean_password(next)?;
    let mut accounts = read(dir);
    let stored = accounts.iter_mut().find(|a| a.account.id == id).ok_or("This account no longer exists.")?;
    if !password_matches(current, &stored.salt, &stored.hash) {
        return Err("The current password is not right.".to_string());
    }
    let mut salt = [0u8; SALT_BYTES];
    random(&mut salt)?;
    stored.salt = hex(&salt);
    stored.hash = hex(&hash_password(next, &salt));
    stored.account.password_changed_at = now();
    write(dir, &accounts)
}

pub fn delete(dir: &Path, id: &str) -> Result<(), String> {
    let mut accounts = read(dir);
    let before = accounts.len();
    accounts.retain(|a| a.account.id != id);
    if accounts.len() == before {
        return Err("This account no longer exists.".to_string());
    }
    write(dir, &accounts)
}

// ---- The file ----

/// The accounts on this machine. A missing or unreadable file means there are none.
fn read(dir: &Path) -> Vec<Stored> {
    std::fs::read_to_string(dir.join(FILE))
        .ok()
        .and_then(|text| serde_json::from_str::<AccountsFile>(&text).ok())
        .map(|file| file.accounts)
        .unwrap_or_default()
}

fn write(dir: &Path, accounts: &[Stored]) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let text = serde_json::to_string_pretty(&AccountsFile { accounts: accounts.to_vec() }).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(FILE), text).map_err(|e| format!("cannot write {FILE}: {e}"))
}

// ---- What counts as a name, an email and a password ----

fn clean_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err("Enter your name.".to_string());
    }
    if name.chars().count() > 80 {
        return Err("Keep the name to 80 characters or fewer.".to_string());
    }
    Ok(name.to_string())
}

/// An email as it is stored and compared: without surrounding space, and in lower case.
fn clean_email(raw: &str) -> Result<String, String> {
    let email = raw.trim().to_lowercase();
    let mut parts = email.split('@');
    let (Some(local), Some(domain), None) = (parts.next(), parts.next(), parts.next()) else {
        return Err(BAD_EMAIL.to_string());
    };
    let ok = !local.is_empty()
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && !domain.contains("..")
        && !email.contains(char::is_whitespace)
        && email.len() <= 254;
    if ok {
        Ok(email)
    } else {
        Err(BAD_EMAIL.to_string())
    }
}

fn clean_password(password: &str) -> Result<(), String> {
    let length = password.chars().count();
    if length < 8 {
        return Err("Use at least 8 characters.".to_string());
    }
    if length > 128 {
        return Err("Keep the password to 128 characters or fewer.".to_string());
    }
    Ok(())
}

// ---- The password ----

fn rounds() -> NonZeroU32 {
    NonZeroU32::new(ROUNDS).unwrap()
}

fn hash_password(password: &str, salt: &[u8]) -> Vec<u8> {
    let mut key = vec![0u8; HASH_BYTES];
    pbkdf2::derive(pbkdf2::PBKDF2_HMAC_SHA256, rounds(), salt, password.as_bytes(), &mut key);
    key
}

/// Whether the password is the one the salt and hash were made from. The comparison itself takes
/// the same time either way.
fn password_matches(password: &str, salt: &str, hash: &str) -> bool {
    match (unhex(salt), unhex(hash)) {
        (Some(salt), Some(hash)) => pbkdf2::verify(pbkdf2::PBKDF2_HMAC_SHA256, rounds(), &salt, password.as_bytes(), &hash).is_ok(),
        _ => false,
    }
}

fn random(bytes: &mut [u8]) -> Result<(), String> {
    SystemRandom::new().fill(bytes).map_err(|_| "The system random number generator is not available.".to_string())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 {
        return None;
    }
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok()).collect()
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(std::path::PathBuf);

    impl Dir {
        fn new() -> Self {
            Dir(std::env::temp_dir().join(format!("analyzer-accounts-{}", uuid::Uuid::new_v4())))
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn profile(account: &Account) -> Profile {
        Profile {
            name: account.name.clone(),
            email: account.email.clone(),
            role: account.role.clone(),
            bio: account.bio.clone(),
            color: account.color,
            avatar: account.avatar.clone(),
        }
    }

    #[test]
    fn an_account_is_registered_and_signed_in_to() {
        let dir = Dir::new();
        let account = register(dir.path(), "  Ada Lovelace ", "Ada@Example.COM", "eight characters").unwrap();
        assert_eq!(account.name, "Ada Lovelace");
        assert_eq!(account.email, "ada@example.com", "the email is stored in one form");

        let again = login(dir.path(), "ada@example.com", "eight characters").unwrap();
        assert_eq!(again.id, account.id);
        assert_eq!(login(dir.path(), " ADA@example.com ", "eight characters").unwrap().id, account.id);
    }

    #[test]
    fn a_wrong_password_and_an_unknown_email_are_told_apart_by_nothing() {
        let dir = Dir::new();
        register(dir.path(), "Ada", "ada@example.com", "eight characters").unwrap();
        let wrong = login(dir.path(), "ada@example.com", "not the password").unwrap_err();
        let unknown = login(dir.path(), "eve@example.com", "eight characters").unwrap_err();
        assert_eq!(wrong, WRONG_CREDENTIALS);
        assert_eq!(unknown, WRONG_CREDENTIALS);
        assert_eq!(login(dir.path(), "not an email", "eight characters").unwrap_err(), WRONG_CREDENTIALS);
    }

    #[test]
    fn the_password_is_not_kept_in_the_file() {
        let dir = Dir::new();
        let account = register(dir.path(), "Ada", "ada@example.com", "eight characters").unwrap();
        let text = std::fs::read_to_string(dir.path().join(FILE)).unwrap();
        assert!(!text.contains("eight characters"));
        // What the frontend is told has no salt or hash in it either.
        let sent = serde_json::to_string(&account).unwrap();
        assert!(!sent.contains("salt") && !sent.contains("hash"));
        // Two accounts with the same password do not share a hash.
        let other = register(dir.path(), "Eve", "eve@example.com", "eight characters").unwrap();
        let stored = read(dir.path());
        assert_ne!(stored[0].hash, stored[1].hash);
        assert_ne!(stored[0].salt, stored[1].salt);
        assert_ne!(account.id, other.id);
    }

    #[test]
    fn registration_refuses_what_is_already_taken_or_not_valid() {
        let dir = Dir::new();
        register(dir.path(), "Ada", "ada@example.com", "eight characters").unwrap();
        assert_eq!(register(dir.path(), "Ada", "ADA@example.com", "another password").unwrap_err(), "An account with this email already exists on this Mac.");
        assert_eq!(register(dir.path(), "", "b@example.com", "eight characters").unwrap_err(), "Enter your name.");
        for bad in ["", "ada", "ada@", "@example.com", "ada@example", "ada@.com", "ada@example.", "ada@ex..ample.com", "ada @example.com"] {
            assert_eq!(register(dir.path(), "B", bad, "eight characters").unwrap_err(), BAD_EMAIL, "{bad:?}");
        }
        assert_eq!(register(dir.path(), "B", "b@example.com", "short").unwrap_err(), "Use at least 8 characters.");
        assert_eq!(read(dir.path()).len(), 1, "nothing was added");
    }

    #[test]
    fn the_profile_is_edited() {
        let dir = Dir::new();
        let ada = register(dir.path(), "Ada", "ada@example.com", "eight characters").unwrap();
        let eve = register(dir.path(), "Eve", "eve@example.com", "eight characters").unwrap();

        let mut edit = profile(&ada);
        edit.name = "Ada L.".to_string();
        edit.role = "  Data analyst ".to_string();
        edit.bio = "Counts things.".to_string();
        edit.color = 9;
        let saved = update_profile(dir.path(), &ada.id, &edit).unwrap();
        assert_eq!(saved.name, "Ada L.");
        assert_eq!(saved.role, "Data analyst");
        assert_eq!(saved.color, 5, "a colour that does not exist is the last one");
        // The session's copy is the same account, read again.
        assert_eq!(find(dir.path(), &ada.id).unwrap().bio, "Counts things.");

        let mut taken = profile(&ada);
        taken.email = "EVE@example.com".to_string();
        assert_eq!(update_profile(dir.path(), &ada.id, &taken).unwrap_err(), "Another account already uses this email.");
        assert_eq!(find(dir.path(), &eve.id).unwrap().email, "eve@example.com");

        let mut photo = profile(&ada);
        photo.avatar = Some("data:image/png;base64,AAAA".to_string());
        assert_eq!(find_after(update_profile(dir.path(), &ada.id, &photo)).avatar.as_deref(), Some("data:image/png;base64,AAAA"));
        photo.avatar = Some("https://example.com/a.png".to_string());
        assert!(update_profile(dir.path(), &ada.id, &photo).is_err());
    }

    fn find_after(result: Result<Account, String>) -> Account {
        result.unwrap()
    }

    #[test]
    fn the_password_is_changed_and_the_old_one_stops_working() {
        let dir = Dir::new();
        let ada = register(dir.path(), "Ada", "ada@example.com", "eight characters").unwrap();
        assert_eq!(change_password(dir.path(), &ada.id, "wrong password", "a new password").unwrap_err(), "The current password is not right.");
        assert_eq!(change_password(dir.path(), &ada.id, "eight characters", "short").unwrap_err(), "Use at least 8 characters.");
        change_password(dir.path(), &ada.id, "eight characters", "a new password").unwrap();
        assert!(login(dir.path(), "ada@example.com", "eight characters").is_err());
        assert!(login(dir.path(), "ada@example.com", "a new password").is_ok());
    }

    #[test]
    fn an_account_is_deleted() {
        let dir = Dir::new();
        let ada = register(dir.path(), "Ada", "ada@example.com", "eight characters").unwrap();
        let eve = register(dir.path(), "Eve", "eve@example.com", "eight characters").unwrap();
        delete(dir.path(), &ada.id).unwrap();
        assert!(find(dir.path(), &ada.id).is_none());
        assert!(find(dir.path(), &eve.id).is_some());
        assert!(delete(dir.path(), &ada.id).is_err());
        assert!(login(dir.path(), "ada@example.com", "eight characters").is_err());
    }

    #[test]
    fn a_remembered_session_is_only_as_good_as_the_account() {
        let dir = Dir::new();
        let ada = register(dir.path(), "Ada", "ada@example.com", "eight characters").unwrap();
        let settings = serde_json::json!({ "session": { "account": ada.id, "since": 42 } });
        let session = remembered(&settings, dir.path()).unwrap();
        assert_eq!(session.account.id, ada.id);
        assert_eq!(session.since, 42);

        delete(dir.path(), &ada.id).unwrap();
        assert!(remembered(&settings, dir.path()).is_none());
        assert!(remembered(&serde_json::json!({}), dir.path()).is_none());
    }

    #[test]
    fn the_session_holds_one_account_at_a_time() {
        let dir = Dir::new();
        let ada = register(dir.path(), "Ada", "ada@example.com", "eight characters").unwrap();
        let eve = register(dir.path(), "Eve", "eve@example.com", "eight characters").unwrap();
        sign_in(ada.clone());
        assert_eq!(current().unwrap().account.id, ada.id);
        sign_in(eve.clone());
        assert_eq!(current().unwrap().account.id, eve.id);
        sign_out();
        assert!(current().is_none());
    }

    #[test]
    fn hex_round_trips_and_refuses_what_is_not_hex() {
        assert_eq!(hex(&[0, 15, 16, 255]), "000f10ff");
        assert_eq!(unhex("000f10ff"), Some(vec![0, 15, 16, 255]));
        assert_eq!(unhex("abc"), None);
        assert_eq!(unhex("zz"), None);
    }

    #[test]
    fn an_account_is_found_by_its_email_in_any_form() {
        let dir = Dir::new();
        let ada = register(dir.path(), "Ada", "ada@example.com", "eight characters").unwrap();
        assert_eq!(find_by_email(dir.path(), " ADA@Example.com ").unwrap().id, ada.id);
        assert!(find_by_email(dir.path(), "eve@example.com").is_none());
        assert!(find_by_email(dir.path(), "not an email").is_none());
    }

    #[test]
    fn the_fields_of_a_profile_are_kept_to_a_length() {
        let dir = Dir::new();
        let ada = register(dir.path(), "Ada", "ada@example.com", "eight characters").unwrap();

        let mut long = profile(&ada);
        long.role = "r".repeat(81);
        assert_eq!(update_profile(dir.path(), &ada.id, &long).unwrap_err(), "Keep the role to 80 characters or fewer.");
        assert_eq!(find(dir.path(), &ada.id).unwrap().role, "", "a profile that was refused is not half saved");
        long.role = "r".repeat(80);
        assert!(update_profile(dir.path(), &ada.id, &long).is_ok());

        let mut wordy = profile(&find(dir.path(), &ada.id).unwrap());
        wordy.bio = "b".repeat(241);
        assert_eq!(update_profile(dir.path(), &ada.id, &wordy).unwrap_err(), "Keep the description to 240 characters or fewer.");
        assert_eq!(find(dir.path(), &ada.id).unwrap().bio, "");
        wordy.bio = format!("  {}  ", "b".repeat(240));
        assert_eq!(update_profile(dir.path(), &ada.id, &wordy).unwrap().bio.len(), 240, "the description is kept without the space around it");

        let mut named = profile(&find(dir.path(), &ada.id).unwrap());
        named.name = "n".repeat(81);
        assert_eq!(update_profile(dir.path(), &ada.id, &named).unwrap_err(), "Keep the name to 80 characters or fewer.");
        named.name = "  Ada  ".to_string();
        assert_eq!(update_profile(dir.path(), &ada.id, &named).unwrap().name, "Ada");

        // What is kept is the last profile that was saved, whole.
        let stored = find(dir.path(), &ada.id).unwrap();
        assert_eq!(stored.name, "Ada");
        assert_eq!(stored.role.len(), 80);
        assert_eq!(stored.bio.len(), 240);
    }

    #[test]
    fn a_photo_is_kept_only_when_it_is_a_picture_of_a_size_that_fits() {
        let dir = Dir::new();
        let ada = register(dir.path(), "Ada", "ada@example.com", "eight characters").unwrap();
        let prefix = "data:image/png;base64,";
        let fits = format!("{prefix}{}", "A".repeat(AVATAR_LIMIT - prefix.len()));
        assert_eq!(fits.len(), AVATAR_LIMIT);

        let mut with = profile(&ada);
        with.avatar = Some(fits.clone());
        assert_eq!(update_profile(dir.path(), &ada.id, &with).unwrap().avatar.as_deref(), Some(fits.as_str()));

        // One character more than fits, and things that are not a picture at all.
        for wrong in [format!("{fits}A"), "data:text/html;base64,AAAA".to_string(), "<script>".to_string()] {
            with.avatar = Some(wrong);
            assert_eq!(update_profile(dir.path(), &ada.id, &with).unwrap_err(), "That picture cannot be used as a profile photo.");
        }
        // Nothing is the same as no photo.
        with.avatar = Some("   ".to_string());
        assert_eq!(update_profile(dir.path(), &ada.id, &with).unwrap().avatar, None);
        assert_eq!(find(dir.path(), &ada.id).unwrap().avatar, None);
    }

    #[test]
    fn an_email_is_kept_to_the_length_one_can_be() {
        let dir = Dir::new();
        // 254 characters: a local part of 64, an @, and a domain of 189.
        let longest = format!("{}@{}.com", "a".repeat(64), "b".repeat(185));
        assert_eq!(longest.len(), 254);
        let ada = register(dir.path(), "Ada", &longest, "eight characters").unwrap();
        assert_eq!(ada.email, longest);
        assert_eq!(register(dir.path(), "Eve", &format!("{longest}x"), "eight characters").unwrap_err(), BAD_EMAIL);
    }

    #[test]
    fn a_password_is_counted_in_characters() {
        let dir = Dir::new();
        // Eight characters, though many more bytes.
        register(dir.path(), "Ada", "ada@example.com", "密码密码密码密码").unwrap();
        assert!(login(dir.path(), "ada@example.com", "密码密码密码密码").is_ok());
        assert_eq!(register(dir.path(), "Eve", "eve@example.com", "七个字符的密码").unwrap_err(), "Use at least 8 characters.");
        assert!(register(dir.path(), "Eve", "eve@example.com", &"x".repeat(128)).is_ok());
        assert_eq!(register(dir.path(), "Fay", "fay@example.com", &"x".repeat(129)).unwrap_err(), "Keep the password to 128 characters or fewer.");
    }

    #[test]
    fn signing_in_follows_an_email_that_was_changed() {
        let dir = Dir::new();
        let ada = register(dir.path(), "Ada", "ada@example.com", "eight characters").unwrap();
        let mut edit = profile(&ada);
        edit.email = "Ada.L@example.com".to_string();
        assert_eq!(update_profile(dir.path(), &ada.id, &edit).unwrap().email, "ada.l@example.com");
        assert!(login(dir.path(), "ada@example.com", "eight characters").is_err(), "the old email is no account's");
        assert_eq!(login(dir.path(), "ada.l@example.com", "eight characters").unwrap().id, ada.id);
        assert!(find_by_email(dir.path(), "ada@example.com").is_none());
    }

    #[test]
    fn an_account_that_is_not_there_cannot_be_changed() {
        let dir = Dir::new();
        register(dir.path(), "Ada", "ada@example.com", "eight characters").unwrap();
        let ghost = Profile { name: "Ghost".to_string(), email: "ghost@example.com".to_string(), role: String::new(), bio: String::new(), color: 0, avatar: None };
        assert_eq!(update_profile(dir.path(), "no-such-id", &ghost).unwrap_err(), "This account no longer exists.");
        assert_eq!(change_password(dir.path(), "no-such-id", "eight characters", "another password").unwrap_err(), "This account no longer exists.");
        // Its email is free for a real account.
        register(dir.path(), "Ghost", "ghost@example.com", "eight characters").unwrap();
    }

    #[test]
    fn a_file_that_is_not_accounts_is_read_as_no_accounts() {
        let dir = Dir::new();
        std::fs::create_dir_all(dir.path()).unwrap();
        std::fs::write(dir.path().join(FILE), "not json").unwrap();
        assert!(read(dir.path()).is_empty());
        register(dir.path(), "Ada", "ada@example.com", "eight characters").unwrap();
        assert_eq!(read(dir.path()).len(), 1, "the file is written again as it should be");

        // An account written without the fields that came later has the defaults for them.
        let text = std::fs::read_to_string(dir.path().join(FILE)).unwrap();
        let bare = ["\"role\": \"\",", "\"bio\": \"\",", "\"color\": 0,", "\"avatar\": null,"]
            .iter()
            .fold(text, |text, field| text.replace(field, ""));
        std::fs::write(dir.path().join(FILE), bare).unwrap();
        let stored = read(dir.path());
        assert_eq!(stored[0].account.name, "Ada");
        assert_eq!(stored[0].account.role, "");
        assert_eq!(stored[0].account.color, 0);
        assert_eq!(stored[0].account.avatar, None);
    }
}
