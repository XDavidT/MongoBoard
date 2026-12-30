//! AWS credentials for MONGODB-AWS (IAM) authentication.
//!
//! Credentials come from the AWS SDK's provider chain: environment variables,
//! `~/.aws` profiles (static keys, `aws login` sessions, SSO, `credential_process`,
//! assume-role), and ECS/EC2 roles. The driver asks the provider again for every
//! new connection, so short-lived credentials (`aws login`, SSO) keep refreshing
//! while a connection stays open.

use aws_config::BehaviorVersion;
use aws_credential_types::provider::{self, future, ProvideCredentials, SharedCredentialsProvider};
use aws_credential_types::Credentials;
use std::time::{Duration, SystemTime};
use tokio::sync::Mutex;

/// Fetch new credentials this long before the old ones expire.
const REFRESH_BEFORE_EXPIRY: Duration = Duration::from_secs(5 * 60);

/// The credentials provider for an AWS profile, or for the default chain when
/// `profile` is empty. It is checked once here so a bad setup fails with a clear
/// message before MongoBoard connects.
pub async fn credentials_provider(
    profile: Option<&str>,
) -> Result<SharedCredentialsProvider, String> {
    let name = profile.map(str::trim).filter(|s| !s.is_empty());
    let label = match name {
        Some(n) => format!("AWS profile \"{n}\""),
        None => "AWS credentials".to_string(),
    };

    let mut loader = aws_config::defaults(BehaviorVersion::latest());
    if let Some(n) = name {
        loader = loader.profile_name(n);
    }
    let config = loader.load().await;
    let inner = config
        .credentials_provider()
        .ok_or_else(|| format!("{label}: no credentials found"))?;

    let cached = SharedCredentialsProvider::new(Cached {
        inner,
        last: Mutex::new(None),
    });
    cached
        .provide_credentials()
        .await
        .map_err(|e| format!("{label}: {}", error_chain(&e)))?;
    Ok(cached)
}

/// Keeps the last credentials until shortly before they expire, so a pool of
/// connections doesn't run `credential_process` or read the token cache each time.
#[derive(Debug)]
struct Cached {
    inner: SharedCredentialsProvider,
    last: Mutex<Option<Credentials>>,
}

fn still_fresh(creds: &Credentials, now: SystemTime) -> bool {
    match creds.expiry() {
        None => true,
        Some(expiry) => now + REFRESH_BEFORE_EXPIRY < expiry,
    }
}

impl ProvideCredentials for Cached {
    fn provide_credentials<'a>(&'a self) -> future::ProvideCredentials<'a>
    where
        Self: 'a,
    {
        future::ProvideCredentials::new(async move {
            let mut last = self.last.lock().await;
            if let Some(creds) = last.as_ref().filter(|c| still_fresh(c, SystemTime::now())) {
                return Ok(creds.clone());
            }
            let creds: provider::Result = self.inner.provide_credentials().await;
            let creds = creds?;
            *last = Some(creds.clone());
            Ok(creds)
        })
    }
}

/// An error and its causes on one line. AWS errors often say only "the credentials
/// provider was not properly configured" at the top and the useful part below.
pub fn error_chain(e: &(dyn std::error::Error + 'static)) -> String {
    let mut out = e.to_string();
    let mut cause = e.source();
    while let Some(c) = cause {
        let text = c.to_string();
        if !text.is_empty() && !out.contains(&text) {
            out.push_str(": ");
            out.push_str(&text);
        }
        cause = c.source();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[derive(Debug)]
    struct Counting {
        calls: Arc<AtomicUsize>,
        expires_in: Option<Duration>,
    }

    impl ProvideCredentials for Counting {
        fn provide_credentials<'a>(&'a self) -> future::ProvideCredentials<'a>
        where
            Self: 'a,
        {
            let n = self.calls.fetch_add(1, Ordering::SeqCst);
            let expiry = self.expires_in.map(|d| SystemTime::now() + d);
            future::ProvideCredentials::ready(Ok(Credentials::new(
                format!("AKID{n}"),
                "secret",
                None,
                expiry,
                "test",
            )))
        }
    }

    fn cached(expires_in: Option<Duration>) -> (Cached, Arc<AtomicUsize>) {
        let calls = Arc::new(AtomicUsize::new(0));
        let inner = SharedCredentialsProvider::new(Counting {
            calls: calls.clone(),
            expires_in,
        });
        (
            Cached {
                inner,
                last: Mutex::new(None),
            },
            calls,
        )
    }

    #[tokio::test]
    async fn keeps_credentials_until_close_to_expiry() {
        let (long, calls) = cached(Some(Duration::from_secs(3600)));
        long.provide_credentials().await.unwrap();
        long.provide_credentials().await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let (short, calls) = cached(Some(Duration::from_secs(60)));
        short.provide_credentials().await.unwrap();
        let second = short.provide_credentials().await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(second.access_key_id(), "AKID1");

        let (forever, calls) = cached(None);
        forever.provide_credentials().await.unwrap();
        forever.provide_credentials().await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    // A profile written by `aws login` has only `login_session = <arn>`; the
    // credentials are in ~/.aws/login/cache/<sha256 of the arn>.json. Without the
    // `credentials-login` feature of aws-config this failed with "the credentials
    // provider was not properly configured". The cached token here is unexpired,
    // so no network call is made. This is the only test that touches AWS_* env vars.
    #[tokio::test]
    async fn aws_login_session_profile() {
        let dir = std::env::temp_dir().join(format!("mongoboard-aws-{}", std::process::id()));
        let cache = dir.join("login-cache");
        std::fs::create_dir_all(&cache).unwrap();
        let config = dir.join("config");
        std::fs::write(
            &config,
            "[default]\nregion = us-east-1\nlogin_session = arn:aws:iam::0123456789012:user/Admin\n\n\
             [profile work]\nregion = us-east-1\nlogin_session = arn:aws:iam::0123456789012:user/Admin\n",
        )
        .unwrap();
        // File name = sha256("arn:aws:iam::0123456789012:user/Admin"); token from aws-config's own tests.
        std::fs::write(
            cache.join("36db1d138ff460920374e4c3d8e01f53f9f73537e89c88d639f68393df0e2726.json"),
            r#"{
                "accessToken": {
                    "accessKeyId": "AKIAIOSFODNN7EXAMPLE",
                    "secretAccessKey": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
                    "sessionToken": "session-token",
                    "accountId": "012345678901",
                    "expiresAt": "2199-12-25T21:30:00Z"
                },
                "tokenType": "aws_sigv4",
                "refreshToken": "refresh-token-value",
                "identityToken": "identity-token-value",
                "clientId": "aws:signin:::cli/same-device",
                "dpopKey": "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIFDZHUzOG1Pzq+6F0mjMlOSp1syN9LRPBuHMoCFXTcXhoAoGCCqGSM49\nAwEHoUQDQgAE9qhj+KtcdHj1kVgwxWWWw++tqoh7H7UHs7oXh8jBbgF47rrYGC+t\ndjiIaHK3dBvvdE7MGj5HsepzLm3Kj91bqA==\n-----END EC PRIVATE KEY-----\n"
            }"#,
        )
        .unwrap();

        for var in [
            "AWS_ACCESS_KEY_ID",
            "AWS_SECRET_ACCESS_KEY",
            "AWS_SESSION_TOKEN",
            "AWS_PROFILE",
            "AWS_WEB_IDENTITY_TOKEN_FILE",
            "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
            "AWS_CONTAINER_CREDENTIALS_FULL_URI",
        ] {
            std::env::remove_var(var);
        }
        std::env::set_var("AWS_CONFIG_FILE", &config);
        std::env::set_var("AWS_SHARED_CREDENTIALS_FILE", dir.join("no-credentials"));
        std::env::set_var("AWS_LOGIN_CACHE_DIRECTORY", &cache);
        std::env::set_var("AWS_EC2_METADATA_DISABLED", "true");

        // Empty profile field: the default chain reads [default].
        let default = credentials_provider(None).await.unwrap();
        let creds = default.provide_credentials().await.unwrap();
        assert_eq!(creds.access_key_id(), "AKIAIOSFODNN7EXAMPLE");
        assert_eq!(creds.session_token(), Some("session-token"));

        // A named profile.
        let work = credentials_provider(Some(" work ")).await.unwrap();
        let creds = work.provide_credentials().await.unwrap();
        assert_eq!(creds.access_key_id(), "AKIAIOSFODNN7EXAMPLE");

        // A missing profile still gives a clear error.
        let err = credentials_provider(Some("nope")).await.unwrap_err();
        assert!(err.starts_with("AWS profile \"nope\""), "{err}");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
