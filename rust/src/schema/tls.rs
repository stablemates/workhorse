//! The rustls connector of a dedicated connection, for each [`Verification`] of libpq.
//!
//! With `prefer` or `require` and no root certificate, the connector encrypts and does not verify
//! the certificate of the server, as libpq does. With `verify-ca` it verifies the chain to a root
//! certificate. With `verify-full` it also verifies that the certificate names the host.
//!
//! A verify mode without `sslrootcert` uses the root certificates of the platform, through
//! rustls-native-certs. libpq does the same with `sslrootcert=system`. The operator manages that
//! store, for example with `update-ca-certificates`, so a private CA works without a file. A
//! compiled-in list, such as webpki-roots, holds only public CAs and changes only with a new build.
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::task::{Context, Poll};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, CryptoProvider};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme,
};
use sha2::{Digest, Sha256, Sha384, Sha512};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_postgres::tls::{ChannelBinding, MakeTlsConnect, TlsConnect, TlsStream};
use tokio_rustls::TlsConnector;
use x509_cert::der::oid::ObjectIdentifier;

use super::database_url::{RootCertificates, Verification};

/// Why the connector cannot start. Each message is a fixed sentence: it does not name the path,
/// because the path is a part of the database URL.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SetupError {
    /// The `sslrootcert` file cannot be read, or it holds no PEM certificate that parses.
    RootFile,
    /// The platform gives no root certificate.
    NoSystemRoots,
}

/// The one crypto provider of the process.
fn provider() -> Arc<CryptoProvider> {
    static PROVIDER: OnceLock<Arc<CryptoProvider>> = OnceLock::new();
    // rustls 0.23.48 deprecates the ring provider because it has no post-quantum key exchange. The
    // aws-lc-rs provider has one, but it adds a C build and an OpenSSL licence to the binary. The
    // runner keeps ring, which gives the classic key exchange.
    #[allow(deprecated)]
    PROVIDER.get_or_init(|| Arc::new(rustls::crypto::ring::default_provider())).clone()
}

/// The ALPN protocol of PostgreSQL. PostgreSQL 17 and later refuse a direct TLS connection
/// (`sslnegotiation=direct`) that does not offer it. libpq 17 and later offer it on each TLS
/// connection, and an older server ignores it.
const POSTGRESQL_ALPN: &[u8] = b"postgresql";

/// The refusal of a direct TLS connection whose server did not select the `postgresql` ALPN
/// protocol. libpq refuses such a server too.
pub(super) const NO_POSTGRESQL_ALPN: &str = "With sslnegotiation=direct, the server must select the postgresql ALPN protocol in the TLS handshake. The server did not select it.";

/// The connector of one dedicated connection. The connection and its cancel requests use it.
///
/// With `direct`, the URL sets `sslnegotiation=direct`: the client sends TLS first, without an
/// SSLRequest. Then the connector refuses a server that does not select the `postgresql` ALPN
/// protocol, before the driver sends the startup message or a cancel request. A server that
/// selects no protocol can be a TLS server of another protocol, as libpq says. After an SSLRequest,
/// the server is PostgreSQL, so the connector accepts a server that selects no protocol, as libpq
/// does. PostgreSQL 16 and earlier select no protocol.
pub(super) fn connector(
    verification: &Verification,
    direct: bool,
) -> Result<Connector, SetupError> {
    Ok(Connector {
        config: Arc::new(client_config(verification)?),
        direct,
        verifies: *verification != Verification::None,
        encrypted: Arc::new(AtomicBool::new(false)),
    })
}

/// The TLS connector of a dedicated connection. See [`connector`].
#[derive(Clone)]
pub(super) struct Connector {
    config: Arc<ClientConfig>,
    direct: bool,
    /// Whether the connector verifies the certificate of the server.
    verifies: bool,
    /// Whether the last connection attempt finished a TLS handshake. The driver makes a
    /// [`HostConnector`] for each attempt, and that clears the value. With `prefer`, a server that
    /// refuses TLS gives an attempt with no handshake.
    encrypted: Arc<AtomicBool>,
}

impl Connector {
    /// Whether the last connection attempt uses TLS and does not verify the certificate of the
    /// server. Read it after the connection opens.
    pub(super) fn unverified_session(&self) -> bool {
        !self.verifies && self.encrypted.load(Ordering::Acquire)
    }
}

/// The connector of one host.
pub(super) struct HostConnector {
    connector: TlsConnector,
    host: String,
    direct: bool,
    encrypted: Arc<AtomicBool>,
}

/// The error of a direct TLS connection whose server did not select the `postgresql` ALPN
/// protocol. Its display is [`NO_POSTGRESQL_ALPN`].
#[derive(Debug)]
struct NoPostgresqlAlpn;

impl std::fmt::Display for NoPostgresqlAlpn {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(NO_POSTGRESQL_ALPN)
    }
}

impl std::error::Error for NoPostgresqlAlpn {}

impl<S> MakeTlsConnect<S> for Connector
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    type Stream = Stream<S>;
    type TlsConnect = HostConnector;
    type Error = io::Error;

    fn make_tls_connect(&mut self, host: &str) -> Result<HostConnector, io::Error> {
        self.encrypted.store(false, Ordering::Release);
        Ok(HostConnector {
            connector: TlsConnector::from(self.config.clone()),
            host: host.to_owned(),
            direct: self.direct,
            encrypted: self.encrypted.clone(),
        })
    }
}

impl<S> TlsConnect<S> for HostConnector
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    type Stream = Stream<S>;
    type Error = io::Error;
    type Future = Pin<Box<dyn Future<Output = io::Result<Stream<S>>> + Send>>;

    fn connect(self, socket: S) -> Self::Future {
        Box::pin(async move {
            let name = ServerName::try_from(self.host)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
            let stream = self.connector.connect(name, socket).await?;
            // The driver writes nothing before this future returns the stream. Thus a server that
            // fails this check gets no startup message and no cancel request.
            if self.direct && stream.get_ref().1.alpn_protocol() != Some(POSTGRESQL_ALPN) {
                return Err(io::Error::new(io::ErrorKind::InvalidData, NoPostgresqlAlpn));
            }
            self.encrypted.store(true, Ordering::Release);
            Ok(Stream(stream))
        })
    }
}

/// The TLS stream of a dedicated connection.
pub(super) struct Stream<S>(tokio_rustls::client::TlsStream<S>);

impl<S> TlsStream for Stream<S>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    fn channel_binding(&self) -> ChannelBinding {
        let certificate = self.0.get_ref().1.peer_certificates().and_then(<[_]>::first);
        certificate
            .and_then(|certificate| server_end_point(certificate))
            .map_or_else(ChannelBinding::none, ChannelBinding::tls_server_end_point)
    }
}

/// The `tls-server-end-point` channel binding of a server certificate (RFC 5929): the hash of the
/// certificate with the hash function of its signature algorithm. MD5 and SHA-1 change to
/// SHA-256. RSASSA-PSS names its hash function in its parameters, and an RSASSA-PSS signature
/// without that parameter uses SHA-1 (RFC 4055). A signature algorithm without one hash function,
/// such as Ed25519, gives `None`, as in libpq and tokio-postgres. The algorithms are those of pgx
/// v5.13.0, and also RSASSA-PSS with SHA-1, as in libpq.
fn server_end_point(certificate: &CertificateDer<'_>) -> Option<Vec<u8>> {
    use x509_cert::der::oid::db::rfc5912::{
        ECDSA_WITH_SHA_256, ECDSA_WITH_SHA_384, ECDSA_WITH_SHA_512, ID_MD_5, ID_RSASSA_PSS,
        ID_SHA_1, ID_SHA_256, ID_SHA_384, ID_SHA_512, MD_5_WITH_RSA_ENCRYPTION,
        SHA_1_WITH_RSA_ENCRYPTION, SHA_256_WITH_RSA_ENCRYPTION, SHA_384_WITH_RSA_ENCRYPTION,
        SHA_512_WITH_RSA_ENCRYPTION,
    };
    use x509_cert::der::Decode;

    let parsed = x509_cert::Certificate::from_der(certificate).ok()?;
    let algorithm = parsed.signature_algorithm();
    let data = certificate.as_ref();
    let sha256 = || Some(Sha256::digest(data).to_vec());
    let sha384 = || Some(Sha384::digest(data).to_vec());
    let sha512 = || Some(Sha512::digest(data).to_vec());
    match algorithm.oid {
        MD_5_WITH_RSA_ENCRYPTION
        | SHA_1_WITH_RSA_ENCRYPTION
        | ECDSA_WITH_SHA_1
        | SHA_256_WITH_RSA_ENCRYPTION
        | ECDSA_WITH_SHA_256 => sha256(),
        SHA_384_WITH_RSA_ENCRYPTION | ECDSA_WITH_SHA_384 => sha384(),
        SHA_512_WITH_RSA_ENCRYPTION | ECDSA_WITH_SHA_512 => sha512(),
        ID_RSASSA_PSS => match pss_hash(algorithm.parameters.as_ref()?)? {
            ID_MD_5 | ID_SHA_1 | ID_SHA_256 => sha256(),
            ID_SHA_384 => sha384(),
            ID_SHA_512 => sha512(),
            _ => None,
        },
        _ => None,
    }
}

/// `ecdsa-with-SHA1` (RFC 5758). The OID database of the `der` crate does not name it.
const ECDSA_WITH_SHA_1: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.10045.4.1");

/// The digests that OpenSSL 3.5 knows by OID, and so accepts as the MGF1 hash of an RSASSA-PSS
/// signature: MD4, MD5, SHA-1, the SHA-2 and SHA-3 families, SHAKE128, SHAKE256, RIPEMD-160,
/// SM3, BLAKE2b-512, BLAKE2s-256, and Whirlpool. The MGF1 hash does not change the binding, but
/// with another MGF1 hash OpenSSL and Go give no signature hash, so the runner gives no binding.
/// OpenSSL also reads some signature algorithm OIDs as a digest; the runner does not.
const MASK_HASHES: [ObjectIdentifier; 20] = [
    ObjectIdentifier::new_unwrap("1.2.840.113549.2.4"),
    ObjectIdentifier::new_unwrap("1.2.840.113549.2.5"),
    ObjectIdentifier::new_unwrap("1.3.14.3.2.26"),
    ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.1"),
    ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.2"),
    ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.3"),
    ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.4"),
    ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.5"),
    ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.6"),
    ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.7"),
    ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.8"),
    ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.9"),
    ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.10"),
    ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.11"),
    ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.12"),
    ObjectIdentifier::new_unwrap("1.3.36.3.2.1"),
    ObjectIdentifier::new_unwrap("1.2.156.10197.1.401"),
    ObjectIdentifier::new_unwrap("1.3.6.1.4.1.1722.12.2.1.16"),
    ObjectIdentifier::new_unwrap("1.3.6.1.4.1.1722.12.2.2.8"),
    ObjectIdentifier::new_unwrap("1.0.10118.3.0.55"),
];

/// The hash algorithm of `RSASSA-PSS-params` (RFC 4055): the `[0]` field, or SHA-1 when the
/// parameters do not give it, as in an empty SEQUENCE. `None` when the parameters are not a
/// valid `RSASSA-PSS-params` value, as OpenSSL and Go give no signature hash for them.
///
/// The value is a SEQUENCE of four optional fields, in this order:
/// `[0]` the hash algorithm, `[1]` MGF1 with a hash algorithm of [`MASK_HASHES`], `[2]` the
/// salt length, and `[3]` the trailer field, which must be 1. A field of another tag, a field out of order, a field two
/// times, or data after the last field makes the value not valid.
fn pss_hash(parameters: &x509_cert::der::Any) -> Option<ObjectIdentifier> {
    use x509_cert::der::asn1::AnyRef;
    use x509_cert::der::oid::db::rfc5912::{ID_MGF_1, ID_SHA_1};
    use x509_cert::der::{Decode, Reader, SliceReader, Tag, Tagged};
    use x509_cert::spki::AlgorithmIdentifierRef;

    if parameters.tag() != Tag::Sequence {
        return None;
    }
    let mut reader = SliceReader::new(parameters.value()).ok()?;
    let mut hash = ID_SHA_1;
    // The lowest tag number that the next field can have.
    let mut next = 0;
    while !reader.is_finished() {
        let field = AnyRef::decode(&mut reader).ok()?;
        let Tag::ContextSpecific { constructed: true, number } = field.tag() else {
            return None;
        };
        let number = number.value();
        if number < next || number > 3 {
            return None;
        }
        next = number + 1;
        // Each field is EXPLICIT, so its content is one complete value.
        let content = field.value();
        match number {
            0 => hash = AlgorithmIdentifierRef::from_der(content).ok()?.oid,
            1 => {
                let mask = AlgorithmIdentifierRef::from_der(content).ok()?;
                if mask.oid != ID_MGF_1 {
                    return None;
                }
                // OpenSSL gives no signature hash for a mask hash that it does not know.
                let mask_hash = mask.parameters?.decode_as::<AlgorithmIdentifierRef<'_>>().ok()?;
                if !MASK_HASHES.contains(&mask_hash.oid) {
                    return None;
                }
            }
            // A salt length is not negative.
            2 => drop(u32::from_der(content).ok()?),
            _ => {
                if u8::from_der(content).ok()? != 1 {
                    return None;
                }
            }
        }
    }
    Some(hash)
}

impl<S> AsyncRead for Stream<S>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_read(context, buffer)
    }
}

impl<S> AsyncWrite for Stream<S>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.0).poll_write(context, buffer)
    }

    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(context)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_shutdown(context)
    }
}

/// The rustls client configuration of a [`Verification`].
fn client_config(verification: &Verification) -> Result<ClientConfig, SetupError> {
    let provider = provider();
    let verifier: Arc<dyn ServerCertVerifier> = match verification {
        Verification::None => Arc::new(AnyCertificate(provider.clone())),
        Verification::Chain(roots) => Arc::new(RootVerifier::new(roots, &provider, false)?),
        Verification::ChainAndHost(roots) => Arc::new(RootVerifier::new(roots, &provider, true)?),
    };
    let mut config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("the ring provider supports the default TLS versions")
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    config.alpn_protocols = vec![POSTGRESQL_ALPN.to_vec()];
    Ok(config)
}

/// The root certificates of a verify mode.
fn root_store(roots: &RootCertificates) -> Result<RootCertStore, SetupError> {
    let mut store = RootCertStore::empty();
    match roots {
        RootCertificates::File(path) => {
            let pem = std::fs::read(path).map_err(|_| SetupError::RootFile)?;
            for certificate in CertificateDer::pem_slice_iter(&pem) {
                store
                    .add(certificate.map_err(|_| SetupError::RootFile)?)
                    .map_err(|_| SetupError::RootFile)?;
            }
            if store.is_empty() {
                return Err(SetupError::RootFile);
            }
        }
        RootCertificates::System => {
            // A certificate of the store that does not parse is left out, as libpq does.
            let found = rustls_native_certs::load_native_certs();
            store.add_parsable_certificates(found.certs);
            if store.is_empty() {
                return Err(SetupError::NoSystemRoots);
            }
        }
    }
    Ok(store)
}

/// The TLS failure under a socket error of the driver: `Some(Some(sentence))` for a certificate
/// that did not verify or a direct server without the `postgresql` ALPN protocol, `Some(None)` for
/// another failure of rustls, and `None` for a failure that is not of TLS.
pub(super) fn failure(io: &io::Error) -> Option<Option<&'static str>> {
    let inner = io.get_ref()?;
    if inner.is::<NoPostgresqlAlpn>() {
        return Some(Some(NO_POSTGRESQL_ALPN));
    }
    Some(certificate_failure(inner.downcast_ref::<rustls::Error>()?))
}

/// The certificate failure of a rustls error, as a fixed sentence, or `None` when the failure is
/// not one of the certificate.
fn certificate_failure(error: &rustls::Error) -> Option<&'static str> {
    let rustls::Error::InvalidCertificate(failure) = error else {
        return None;
    };
    Some(match failure {
        CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. } => {
            "The certificate of the PostgreSQL server is not valid for the host name of the database URL."
        }
        CertificateError::UnknownIssuer => {
            "The certificate of the PostgreSQL server does not chain to a trusted root certificate."
        }
        _ => "The certificate of the PostgreSQL server is not valid.",
    })
}

/// A verifier that checks the chain with the webpki verifier of rustls. Without `host` it accepts
/// a certificate that names another host, as libpq does with `verify-ca`. The webpki verifier
/// checks the chain before the name, so a name failure comes only after a valid chain.
#[derive(Debug)]
struct RootVerifier {
    webpki: Arc<WebPkiServerVerifier>,
    host: bool,
}

impl RootVerifier {
    fn new(
        roots: &RootCertificates,
        provider: &Arc<CryptoProvider>,
        host: bool,
    ) -> Result<Self, SetupError> {
        let store = Arc::new(root_store(roots)?);
        let webpki = WebPkiServerVerifier::builder_with_provider(store, provider.clone())
            .build()
            .map_err(|_| SetupError::RootFile)?;
        Ok(Self { webpki, host })
    }
}

impl ServerCertVerifier for RootVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let verified = self.webpki.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        );
        match verified {
            Err(rustls::Error::InvalidCertificate(
                CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. },
            )) if !self.host => Ok(ServerCertVerified::assertion()),
            other => other,
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.webpki.verify_tls12_signature(message, certificate, signature)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.webpki.verify_tls13_signature(message, certificate, signature)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.webpki.supported_verify_schemes()
    }
}

/// A verifier that accepts each certificate, and checks the handshake signatures with the
/// certificate that the server sent. The connection is encrypted, but a peer that holds another
/// certificate can take the place of the server.
#[derive(Debug)]
struct AnyCertificate(Arc<CryptoProvider>);

impl ServerCertVerifier for AnyCertificate {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(
            message,
            certificate,
            signature,
            &self.0.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            message,
            certificate,
            signature,
            &self.0.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    #[test]
    fn each_client_configuration_offers_the_postgresql_alpn() {
        let root =
            std::env::temp_dir().join(format!("workhorse-schema-alpn-{}.pem", std::process::id()));
        let authority = rcgen::CertifiedIssuer::self_signed(
            {
                let mut params =
                    rcgen::CertificateParams::new(Vec::<String>::new()).expect("CA parameters");
                params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
                params
            },
            rcgen::KeyPair::generate().expect("a CA key"),
        )
        .expect("a CA certificate");
        std::fs::write(&root, authority.pem()).expect("write the root file");
        let file = RootCertificates::File(root.clone());
        for verification in [
            Verification::None,
            Verification::Chain(file.clone()),
            Verification::ChainAndHost(file),
        ] {
            let config = client_config(&verification).expect("a client configuration");
            assert_eq!(config.alpn_protocols, vec![b"postgresql".to_vec()], "{verification:?}");
        }
        let _ = std::fs::remove_file(root);
    }

    #[test]
    fn the_channel_binding_hashes_the_certificate_with_the_hash_of_its_signature() {
        let certificate = |algorithm: &'static rcgen::SignatureAlgorithm| {
            let key = rcgen::KeyPair::generate_for(algorithm).expect("a key");
            let params = rcgen::CertificateParams::new(vec!["localhost".to_owned()])
                .expect("certificate parameters");
            CertificateDer::from(params.self_signed(&key).expect("a certificate").der().to_vec())
        };
        let p256 = certificate(&rcgen::PKCS_ECDSA_P256_SHA256);
        assert_eq!(server_end_point(&p256), Some(Sha256::digest(&p256).to_vec()));
        let p384 = certificate(&rcgen::PKCS_ECDSA_P384_SHA384);
        assert_eq!(server_end_point(&p384), Some(Sha384::digest(&p384).to_vec()));
        // Ed25519 has no separate hash function, so libpq gives no channel binding.
        assert_eq!(server_end_point(&certificate(&rcgen::PKCS_ED25519)), None);
        assert_eq!(server_end_point(&CertificateDer::from(vec![0, 1, 2])), None);
    }

    /// A self-signed RSASSA-PSS certificate that OpenSSL 3.5 made, with SHA-256, MGF1 with
    /// SHA-256, and a salt of 32 bytes:
    /// `openssl req -x509 -newkey rsa:2048 -sha256 -sigopt rsa_padding_mode:pss
    /// -sigopt rsa_pss_saltlen:32 -subj /CN=localhost -nodes`. The key is not kept.
    const OPENSSL_RSA_PSS_SHA256: &str = "\
-----BEGIN CERTIFICATE-----\n\
MIIDczCCAiegAwIBAgIUUXta8qvhIeNWzpezQ4pSJXpaAeUwQQYJKoZIhvcNAQEK\n\
MDSgDzANBglghkgBZQMEAgEFAKEcMBoGCSqGSIb3DQEBCDANBglghkgBZQMEAgEF\n\
AKIDAgEgMBQxEjAQBgNVBAMMCWxvY2FsaG9zdDAgFw0yNjEyMDgwMjI3NTZaGA8y\n\
MTI2MTExNDAyMjc1NlowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG\n\
9w0BAQEFAAOCAQ8AMIIBCgKCAQEApob891TAOraNFOGGoy+WQncS0QschhwFBzny\n\
Ou19cjZSMBu1mKbyoy+dGUz5O2m3oBAsg4nzgRzZmsgg5tP8yWxZtiXkzFRlR8ni\n\
kjAhcH2as/oVRUsN+waEEZnkIsvwBIKAFZZYWk1OZ+n3/TgwmHGseiVj1wJtUmP8\n\
PCWcWB6SONzN/nlEJd14wILYrTfVOuaSVcwlQaTdDmRZztj+UHaK8HEi/c4y1ddn\n\
X6uJfLQiCyI7FbUgVV3U6XqXgNVQhbp4NJXTuiFVDlXAnveZbOP9aoMQ9kdZ0L9B\n\
qogXZdp71/eTsgKIkRGnF2ZK7c3ZVtzm/s/7vma4ydmWChC93wIDAQABo1MwUTAd\n\
BgNVHQ4EFgQUISdq5VV0F/csXflpixxlk8p+uU4wHwYDVR0jBBgwFoAUISdq5VV0\n\
F/csXflpixxlk8p+uU4wDwYDVR0TAQH/BAUwAwEB/zBBBgkqhkiG9w0BAQowNKAP\n\
MA0GCWCGSAFlAwQCAQUAoRwwGgYJKoZIhvcNAQEIMA0GCWCGSAFlAwQCAQUAogMC\n\
ASADggEBAJ0+1B/zHDct0qAXAo3tyyuWTuZ1IEfS0vUmklSKGvNRqyQXbB24O0ae\n\
4A9X+Ct9EQLSOnWMlonFE3MATy6kwHfglsg0j09ZXEIWK8UvA6pXCKwrvyiLwYJQ\n\
+2iSmrUBE40eTua4DnKEkqQoPmVs1b6revDCTHBt1IpIJjZ7JGi9/INIeGExbIcU\n\
XQaG1gNCwJoVeRl0KC9nOk0MSF727U8VDdD8uabkHcPx+trhrq3ilzjHoimVdE5K\n\
tlge0EqIlt4En8Ly6aNORuup36x9Mq0FZphXwxXTldjB6LHRXIHpCXxFSd6qUArQ\n\
1bNuSFmuJdFO0HWKShzoAD/Fvixxf3s=\n\
-----END CERTIFICATE-----\n";

    #[test]
    fn an_rsa_pss_certificate_of_openssl_gives_the_hash_of_its_parameters() {
        let certificate =
            CertificateDer::from_pem_slice(OPENSSL_RSA_PSS_SHA256.as_bytes()).expect("a PEM");
        assert_eq!(server_end_point(&certificate), Some(Sha256::digest(&certificate).to_vec()));
    }

    /// DER of one tag with a short length.
    fn tlv(tag: u8, content: &[u8]) -> Vec<u8> {
        let mut out = vec![tag, u8::try_from(content.len()).expect("a short content")];
        out.extend(content);
        out
    }

    /// `RSASSA-PSS-params` with the hash algorithm `hash` and a salt of 32 bytes.
    pub(crate) fn pss_parameters(hash: &str) -> Vec<u8> {
        use x509_cert::der::Encode;
        let oid: x509_cert::der::oid::ObjectIdentifier = hash.parse().expect("an OID");
        let mut algorithm = oid.to_der().expect("the OID");
        algorithm.extend([5, 0]);
        let mut fields = tlv(0xa0, &tlv(0x30, &algorithm));
        fields.extend(tlv(0xa2, &[2, 1, 32]));
        tlv(0x30, &fields)
    }

    /// `RSASSA-PSS-params` with SHA-256, MGF1 with SHA-256, a salt of 32 bytes, and the DER
    /// `trailer` field.
    fn full_pss_parameters(trailer: &[u8]) -> Vec<u8> {
        let sha256 = [6, 9, 0x60, 0x86, 0x48, 1, 0x65, 3, 4, 2, 1, 5, 0];
        let mgf1 = [6, 9, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 1, 8];
        let mut mask = mgf1.to_vec();
        mask.extend(tlv(0x30, &sha256));
        let mut fields = tlv(0xa0, &tlv(0x30, &sha256));
        fields.extend(tlv(0xa1, &tlv(0x30, &mask)));
        fields.extend(tlv(0xa2, &[2, 1, 32]));
        fields.extend(tlv(0xa3, trailer));
        tlv(0x30, &fields)
    }

    /// `RSASSA-PSS-params` with SHA-256, MGF1 with the hash `mask_hash` and no hash parameters,
    /// and a salt of 32 bytes.
    fn pss_parameters_with_mask(mask_hash: &str) -> Vec<u8> {
        use x509_cert::der::Encode;
        let oid: x509_cert::der::oid::ObjectIdentifier = mask_hash.parse().expect("an OID");
        let mut mask = vec![6, 9, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 1, 8];
        mask.extend(tlv(0x30, &oid.to_der().expect("the OID")));
        let mut fields = tlv(0xa0, &tlv(0x30, &[6, 9, 0x60, 0x86, 0x48, 1, 0x65, 3, 4, 2, 1]));
        fields.extend(tlv(0xa1, &tlv(0x30, &mask)));
        fields.extend(tlv(0xa2, &[2, 1, 32]));
        tlv(0x30, &fields)
    }

    #[test]
    fn the_mask_hash_must_be_a_hash_that_openssl_knows() {
        use x509_cert::der::oid::db::rfc5912::ID_SHA_256;
        use x509_cert::der::{Any, Decode};
        // OpenSSL 3.5 gives SHA-256 for each known mask hash, and NID_undef for 1.2.3.4.
        for oid in MASK_HASHES {
            let bytes = pss_parameters_with_mask(&oid.to_string());
            let parameters = Any::from_der(&bytes).expect("DER");
            assert_eq!(pss_hash(&parameters), Some(ID_SHA_256), "{oid}");
        }
        // 1.2.3.4 is unknown, MGF1 and SHA-512/t are not digests of OpenSSL, and MD2 is not in
        // its default provider.
        for oid in
            ["1.2.3.4", "1.2.840.113549.1.1.8", "2.16.840.1.101.3.4.2.13", "1.2.840.113549.2.2"]
        {
            let bytes = pss_parameters_with_mask(oid);
            let parameters = Any::from_der(&bytes).expect("DER");
            assert_eq!(pss_hash(&parameters), None, "{oid}");
        }
    }

    /// SEQUENCE values that are valid DER but not valid `RSASSA-PSS-params` values.
    fn malformed_pss_parameters() -> Vec<Vec<u8>> {
        let sha256 = tlv(0xa0, &tlv(0x30, &[6, 9, 0x60, 0x86, 0x48, 1, 0x65, 3, 4, 2, 1]));
        let salt = tlv(0xa2, &[2, 1, 32]);
        let twice = [sha256.clone(), sha256.clone()].concat();
        let out_of_order = [salt.clone(), sha256.clone()].concat();
        let trailing = [sha256.clone(), vec![2, 1, 0]].concat();
        let another_mask = tlv(0xa1, &tlv(0x30, &[6, 3, 0x2a, 3, 4]));
        // MGF1 with the unknown hash 1.2.3.4. OpenSSL gives NID_undef, and Go gives
        // UnknownSignatureAlgorithm.
        let unknown_mask_hash = tlv(
            0xa1,
            &tlv(
                0x30,
                &[
                    &[6, 9, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 1, 8][..],
                    &tlv(0x30, &[6, 3, 0x2a, 3, 4, 5, 0]),
                ]
                .concat(),
            ),
        );
        vec![
            // An INTEGER is not a field.
            vec![0x30, 3, 2, 1, 0],
            // A [1] field with no AlgorithmIdentifier, and a [2] field with no INTEGER.
            vec![0x30, 2, 0xa1, 0],
            vec![0x30, 3, 0xa2, 1, 0],
            // A [4] field does not exist.
            vec![0x30, 2, 0xa4, 0],
            tlv(0x30, &twice),
            tlv(0x30, &out_of_order),
            tlv(0x30, &trailing),
            tlv(0x30, &[sha256.clone(), another_mask].concat()),
            tlv(0x30, &[sha256.clone(), unknown_mask_hash, salt.clone()].concat()),
            // A negative salt length, and a trailer field that is not 1.
            tlv(0x30, &[sha256, tlv(0xa2, &[2, 1, 0xff])].concat()),
            full_pss_parameters(&[2, 1, 2]),
        ]
    }

    #[test]
    fn malformed_pss_parameters_give_no_hash() {
        use x509_cert::der::{Any, Decode};
        for bytes in malformed_pss_parameters() {
            let parameters = Any::from_der(&bytes).expect("DER");
            assert_eq!(pss_hash(&parameters), None, "{bytes:02x?}");
        }
        let empty = Any::from_der(&[0x30, 0]).expect("DER");
        assert_eq!(pss_hash(&empty), Some(x509_cert::der::oid::db::rfc5912::ID_SHA_1));
    }

    /// The certificate with the signature algorithm `oid` and its DER `parameters`, in the
    /// certificate and in its `tbsCertificate`. The signature does not change, so it does not
    /// verify. A verifier that checks no certificate accepts it.
    pub(crate) fn relabel(der: &[u8], oid: &str, parameters: Option<&[u8]>) -> Vec<u8> {
        use x509_cert::der::{Any, Decode, Encode};
        let mut certificate = Vec::<Any>::from_der(der).expect("a certificate");
        let mut tbs = certificate[0].decode_as::<Vec<Any>>().expect("tbsCertificate");
        let algorithm = x509_cert::spki::AlgorithmIdentifierOwned {
            oid: oid.parse().expect("an OID"),
            parameters: parameters.map(|bytes| Any::from_der(bytes).expect("DER parameters")),
        };
        let signature = tbs.iter_mut().find(|field| **field == certificate[1]).expect("signature");
        *signature = Any::encode_from(&algorithm).expect("the algorithm");
        certificate[1] = signature.clone();
        certificate[0] = Any::encode_from(&tbs).expect("tbsCertificate");
        certificate.to_der().expect("the certificate")
    }

    #[test]
    fn rsa_pss_uses_the_hash_of_its_parameters_and_sha_1_changes_to_sha_256() {
        let key = rcgen::KeyPair::generate().expect("a key");
        let params =
            rcgen::CertificateParams::new(vec!["localhost".to_owned()]).expect("parameters");
        let original = params.self_signed(&key).expect("a certificate").der().to_vec();
        const PSS: &str = "1.2.840.113549.1.1.10";
        let sha256 = |der: &[u8]| Some(Sha256::digest(der).to_vec());
        // The expected binding of a certificate.
        type Expected = fn(&[u8]) -> Option<Vec<u8>>;
        let cases: [(Option<Vec<u8>>, Expected); 11] = [
            (Some(pss_parameters("2.16.840.1.101.3.4.2.1")), sha256),
            (Some(pss_parameters("2.16.840.1.101.3.4.2.2")), |der| {
                Some(Sha384::digest(der).to_vec())
            }),
            (Some(pss_parameters("2.16.840.1.101.3.4.2.3")), |der| {
                Some(Sha512::digest(der).to_vec())
            }),
            (Some(pss_parameters("1.3.14.3.2.26")), sha256),
            (Some(pss_parameters("1.2.840.113549.2.5")), sha256),
            // No hash field: the default is SHA-1, so the binding uses SHA-256.
            (Some(vec![0x30, 0]), sha256),
            // SHA-224 is not in the list of pgx.
            (Some(pss_parameters("2.16.840.1.101.3.4.2.4")), |_| None),
            (None, |_| None),
            (Some(vec![5, 0]), |_| None),
            (Some(vec![0x30, 3, 0xa0, 1, 0]), |_| None),
            // The PSS parameters of an OpenSSL certificate: SHA-256, MGF1 with SHA-256, salt 32.
            (Some(full_pss_parameters(&[2, 1, 1])), sha256),
        ];
        for (parameters, expected) in cases {
            let der = CertificateDer::from(relabel(&original, PSS, parameters.as_deref()));
            assert_eq!(server_end_point(&der), expected(&der), "{parameters:02x?}");
        }
        // Parameters that are not a valid RSASSA-PSS-params value give no binding, as OpenSSL
        // and Go give no signature hash for them.
        for parameters in malformed_pss_parameters() {
            let der = CertificateDer::from(relabel(&original, PSS, Some(&parameters)));
            assert_eq!(server_end_point(&der), None, "{parameters:02x?}");
        }
        // ecdsa-with-SHA1 changes to SHA-256, as in pgx.
        let der = CertificateDer::from(relabel(&original, "1.2.840.10045.4.1", None));
        assert_eq!(server_end_point(&der), sha256(&der));
    }
}
