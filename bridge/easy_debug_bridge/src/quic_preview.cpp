#include "easy_debug_bridge/quic_preview.hpp"
#include "easy_debug_bridge/preview_packets.hpp"

#include <arpa/inet.h>
#include <atomic>
#include <cstdlib>
#include <msquic.h>
#include <mutex>
#include <openssl/pkcs12.h>
#include <openssl/rand.h>
#include <openssl/x509v3.h>
#include <stdexcept>
#include <zstd.h>

namespace easy_debug_bridge {
namespace {
namespace packets = preview_packets;
using Clock = QuicPreview::Clock;

uint64_t micros(Clock::time_point when = Clock::now()) {
  return std::chrono::duration_cast<std::chrono::microseconds>(when.time_since_epoch()).count();
}

void check(bool ok) {
  if (!ok) throw std::runtime_error("QUIC initialization failed");
}

std::string hex(const uint8_t* data, size_t count) {
  const char* digits = "0123456789abcdef";
  std::string out;
  out.reserve(count * 2);
  for (size_t i = 0; i < count; ++i) {
    out += digits[data[i] >> 4];
    out += digits[data[i] & 15];
  }
  return out;
}

QUIC_ADDR address(const char* env) {
  QUIC_ADDR result{};
  const char* value = std::getenv(env);
  result.Ipv4.sin_family = AF_INET;
  check(value && inet_pton(AF_INET, value, &result.Ipv4.sin_addr) == 1);
  const auto n = ntohl(result.Ipv4.sin_addr.s_addr);
  check((n >> 24) == 10 || (n >> 20) == 0xac1 || (n >> 16) == 0xc0a8 ||
        (n >> 16) == 0xa9fe || n == 0x7f000001);
  return result;
}

// Per authenticated preview attachment. No private key on disk, no system
// trust store, no reuse across connections. The DER is pinned over SSH.
std::string server_credentials(const QUIC_API_TABLE* api, HQUIC config) {
  std::unique_ptr<EVP_PKEY, decltype(&EVP_PKEY_free)> key(
      EVP_EC_gen("prime256v1"), EVP_PKEY_free);
  std::unique_ptr<X509, decltype(&X509_free)> cert(X509_new(), X509_free);
  check(key && cert);
  X509* x = cert.get();
  check(X509_set_version(x, 2) && ASN1_INTEGER_set(X509_get_serialNumber(x), 1) &&
        X509_set_pubkey(x, key.get()));
  // Both machines may have different wall clocks. The private key is live
  // for just one SSH preview attachment regardless of the X.509 dates.
  check(ASN1_TIME_set_string(X509_getm_notBefore(x), "20200101000000Z") &&
        ASN1_TIME_set_string(X509_getm_notAfter(x), "21000101000000Z"));
  auto* name = X509_get_subject_name(x);
  check(X509_NAME_add_entry_by_txt(name, "CN", MBSTRING_ASC,
        reinterpret_cast<const unsigned char*>("rebotarm.invalid"), -1, -1, 0) &&
        X509_set_issuer_name(x, name));
  std::unique_ptr<X509_EXTENSION, decltype(&X509_EXTENSION_free)> san(
      X509V3_EXT_conf_nid(nullptr, nullptr, NID_subject_alt_name, "DNS:rebotarm.invalid"),
      X509_EXTENSION_free);
  check(san && X509_add_ext(x, san.get(), -1) && X509_sign(x, key.get(), EVP_sha256()) > 0);
  std::unique_ptr<PKCS12, decltype(&PKCS12_free)> bundle(
      PKCS12_create("", nullptr, key.get(), x, nullptr, 0, 0, 1, 1, 0), PKCS12_free);
  check(bundle != nullptr);
  const int size = i2d_PKCS12(bundle.get(), nullptr);
  check(size > 0);
  std::vector<uint8_t> pfx(size);
  uint8_t* p = pfx.data();
  check(i2d_PKCS12(bundle.get(), &p) == size);
  QUIC_CERTIFICATE_PKCS12 pkcs{pfx.data(), uint32_t(size), ""};
  QUIC_CREDENTIAL_CONFIG credentials{};
  credentials.Type = QUIC_CREDENTIAL_TYPE_CERTIFICATE_PKCS12;
  credentials.CertificatePkcs12 = &pkcs;
  const auto status = api->ConfigurationLoadCredential(config, &credentials);
  OPENSSL_cleanse(pfx.data(), pfx.size());
  check(QUIC_SUCCEEDED(status));
  const int length = i2d_X509(x, nullptr);
  check(length > 0);
  std::vector<uint8_t> der(length);
  p = der.data();
  check(i2d_X509(x, &p) == length);
  return hex(der.data(), der.size());
}

class Sender final : public QuicPreview {
  const QUIC_API_TABLE* api_ = nullptr;
  HQUIC registration_ = nullptr, config_ = nullptr, listener_ = nullptr;
  QUIC_ADDR peer_{}, local_{};
  std::string offer_;
  std::array<uint8_t, 32> secret_{};
  std::mutex mutex_;
  HQUIC connection_ = nullptr;
  bool connected_ = false, capable_ = false;
  std::atomic<uint64_t> active_until_{0}, attempts_{0};
  std::mutex producer_mutex_;
  packets::Batch<QUIC_BUFFER> batch_;
  std::vector<uint8_t> delta_;
  std::unique_ptr<ZSTD_CCtx, decltype(&ZSTD_freeCCtx)> compressor_{ZSTD_createCCtx(), ZSTD_freeCCtx};
  uint64_t next_at_ = 0;
  uint32_t spacing_us_ = 0;

  // Heartbeats are generated and released on the connection callback thread.
  // They must not take the writer's buffer or wait for image compression.
  uint8_t reply_[28] = {'R', 'Q', 'A', '1'};
  QUIC_BUFFER heartbeat_{sizeof(reply_), reply_};
  bool heartbeat_pending_ = false;

  static QUIC_STATUS QUIC_API accept(HQUIC, void* ctx, QUIC_LISTENER_EVENT* event) {
    if (event->Type != QUIC_LISTENER_EVENT_NEW_CONNECTION) return QUIC_STATUS_SUCCESS;
    auto& self = *static_cast<Sender*>(ctx);
    auto& request = event->NEW_CONNECTION;
    if (!QuicAddrCompareIp(&self.peer_, request.Info->RemoteAddress) ||
        !QuicAddrCompareIp(&self.local_, request.Info->LocalAddress))
      return QUIC_STATUS_CONNECTION_REFUSED;
    std::lock_guard<std::mutex> lock(self.mutex_);
    if (self.connection_) return QUIC_STATUS_CONNECTION_REFUSED;
    self.connection_ = request.Connection;
    self.api_->SetCallbackHandler(request.Connection, reinterpret_cast<void*>(on_event), ctx);
    const auto status = self.api_->ConnectionSetConfiguration(request.Connection, self.config_);
    if (QUIC_FAILED(status)) self.connection_ = nullptr;
    return status;
  }

  static QUIC_STATUS QUIC_API on_event(HQUIC conn, void* ctx, QUIC_CONNECTION_EVENT* event) {
    auto& self = *static_cast<Sender*>(ctx);
    switch (event->Type) {
      case QUIC_CONNECTION_EVENT_CONNECTED: {
        self.connected_ = true;
        // MsQuic can process transport parameters before ListenerAccept.
        // The initial state-change event need not reach this callback.
        BOOLEAN enabled = FALSE;
        uint32_t size = sizeof(enabled);
        self.capable_ = QUIC_SUCCEEDED(self.api_->GetParam(
            conn, QUIC_PARAM_CONN_DATAGRAM_SEND_ENABLED, &size, &enabled)) && enabled;
        break;
      }
      case QUIC_CONNECTION_EVENT_DATAGRAM_STATE_CHANGED:
        self.capable_ = event->DATAGRAM_STATE_CHANGED.SendEnabled &&
            event->DATAGRAM_STATE_CHANGED.MaxSendLength >= packets::chunk + packets::header;
        if (!self.capable_) self.active_until_ = 0;
        break;
      case QUIC_CONNECTION_EVENT_DATAGRAM_RECEIVED: {
        const auto& dg = event->DATAGRAM_RECEIVED;
        if (!self.connected_ || !self.capable_) break;
        if ((dg.Flags & QUIC_RECEIVE_FLAG_0_RTT) ||
            dg.Buffer->Length != 40 ||
            CRYPTO_memcmp(dg.Buffer->Buffer, self.secret_.data(), self.secret_.size())) {
          self.api_->ConnectionShutdown(conn, QUIC_CONNECTION_SHUTDOWN_FLAG_NONE, 1);
          break;
        }
        // Only 32 private challenge bytes + 8 echo bytes are accepted.
        // No parser, ROS handles, motion heartbeat or control path here.
        if (self.heartbeat_pending_) break;
        std::memcpy(self.reply_ + 4, dg.Buffer->Buffer + 32, 8);
        const uint64_t current = micros();
        packets::put(self.reply_ + 12, current, 8);
        packets::put(self.reply_ + 20, self.attempts_.load(), 8);
        self.heartbeat_pending_ = true;
        if (QUIC_SUCCEEDED(self.api_->DatagramSend(
              conn, &self.heartbeat_, 1, QUIC_SEND_FLAG_NONE, &self.heartbeat_)))
          self.active_until_ = current + 1000000;
        else
          self.heartbeat_pending_ = false;
        break;
      }
      case QUIC_CONNECTION_EVENT_DATAGRAM_SEND_STATE_CHANGED: {
        auto& d = event->DATAGRAM_SEND_STATE_CHANGED;
        if (d.ClientContext && (d.State == QUIC_DATAGRAM_SEND_SENT || QUIC_DATAGRAM_SEND_STATE_IS_FINAL(d.State))) {
          if (d.ClientContext == &self.heartbeat_) self.heartbeat_pending_ = false;
          else self.batch_.complete();
          d.ClientContext = nullptr;
        }
        break;
      }
      case QUIC_CONNECTION_EVENT_SHUTDOWN_COMPLETE: {
        std::lock_guard<std::mutex> lock(self.mutex_);
        self.active_until_ = 0;
        self.connected_ = self.capable_ = false;
        self.connection_ = nullptr;
        self.api_->ConnectionClose(conn);
        break;
      }
      default: break;
    }
    return QUIC_STATUS_SUCCESS;
  }

 public:
  void open() {
    local_ = address("REBOTARM_QUIC_BIND");
    peer_ = address("REBOTARM_QUIC_PEER");
    check(RAND_bytes(secret_.data(), secret_.size()) == 1);
    check(QUIC_SUCCEEDED(MsQuicOpen2(&api_)));
    QUIC_REGISTRATION_CONFIG app{"rebotarm-preview", QUIC_EXECUTION_PROFILE_LOW_LATENCY};
    check(QUIC_SUCCEEDED(api_->RegistrationOpen(&app, &registration_)));
    uint8_t protocol[] = "rebotarm-rgbd-v1";
    QUIC_BUFFER alpn{sizeof(protocol)-1, protocol};
    QUIC_SETTINGS options{};
    options.IsSet.DatagramReceiveEnabled = options.DatagramReceiveEnabled = 1;
    // On the IPv4 preview path this leaves 1220 bytes for UDP payload.
    // With the desktop's 20-byte CID, full RQD1 datagrams meet MsQuic 2.6's
    // packet fill threshold for coalescing. Older peers need no wire change.
    options.IsSet.MinimumMtu = options.IsSet.MaximumMtu = 1;
    options.MinimumMtu = options.MaximumMtu = 1248;
    options.IsSet.MigrationEnabled = 1;
    options.MigrationEnabled = 0;
    options.IsSet.IdleTimeoutMs = 1;
    options.IdleTimeoutMs = 2200;
    options.IsSet.HandshakeIdleTimeoutMs = 1;
    options.HandshakeIdleTimeoutMs = 1500;
    check(QUIC_SUCCEEDED(api_->ConfigurationOpen(registration_, &alpn, 1, &options,
                                                sizeof(options), nullptr, &config_)));
    const std::string cert = server_credentials(api_, config_);
    check(QUIC_SUCCEEDED(api_->ListenerOpen(registration_, accept, this, &listener_)));
    check(QUIC_SUCCEEDED(api_->ListenerStart(listener_, &alpn, 1, &local_)));
    QUIC_ADDR bound{};
    uint32_t len = sizeof(bound);
    check(QUIC_SUCCEEDED(api_->GetParam(listener_, QUIC_PARAM_LISTENER_LOCAL_ADDRESS, &len, &bound)));
    offer_ = "{\"endpoint\":\"" + std::string(std::getenv("REBOTARM_QUIC_BIND")) + ":" +
        std::to_string(QuicAddrGetPort(&bound)) + "\",\"cert\":\"" + cert +
        "\",\"secret\":\"" + hex(secret_.data(), secret_.size()) + "\"}";
  }

  ~Sender() override {
    if (listener_) api_->ListenerClose(listener_);
    if (registration_) api_->RegistrationShutdown(registration_, QUIC_CONNECTION_SHUTDOWN_FLAG_SILENT, 0);
    if (config_) api_->ConfigurationClose(config_);
    if (registration_) api_->RegistrationClose(registration_);
    if (api_) MsQuicClose(api_);
  }

  std::string offer_json() const override { return offer_; }

  Result send(uint64_t sequence, const std::vector<uint8_t>& frame, Clock::time_point deadline) noexcept override {
    const auto now = micros();
    if (active_until_ <= now || frame.size() > packets::limit) return Result::use_websocket;
    ++attempts_;
    std::unique_lock<std::mutex> producer(producer_mutex_, std::try_to_lock);
    if (!producer || now >= micros(deadline)) return Result::dropped;
    // One frame maximum outstanding. Pace subsequent frames down when
    // MsQuic cannot drain the previous one. Never build a reliable backlog.
    if (now < next_at_) return Result::dropped;
    if (batch_.busy()) {
      spacing_us_ = std::min(150000u, spacing_us_ + 16000);
      next_at_ = now + spacing_us_;
      return Result::dropped;
    }
    spacing_us_ = spacing_us_ > 1000 ? spacing_us_ - 1000 : 0;
    next_at_ = now + spacing_us_;
    try {
      auto encode = [&](uint8_t* output, size_t size) {
        if (!compressor_) return size;
        // Six is the smallest common stride for interleaved RGB8 and Z16.
        if (delta_.size() < size) delta_.resize(size);
        std::memcpy(delta_.data(), frame.data(), std::min<size_t>(size, 6));
        for (size_t i = 6; i < size; ++i) delta_[i] = uint8_t(frame[i] - frame[i - 6]);
        const auto bytes = ZSTD_compressCCtx(compressor_.get(), output, size, delta_.data(), size, 1);
        return ZSTD_isError(bytes) ? size : bytes;
      };
      if (!batch_.prepare(sequence, now, frame, encode)) return Result::dropped;
      std::lock_guard<std::mutex> lock(mutex_);
      if (!connection_ || active_until_ <= micros()) return Result::use_websocket;
      // MsQuic 2.6 ignores DELAY_SEND for datagrams. Submit the prebuilt
      // batch back to back and let its Linux datapath coalesce UDP sends.
      const bool sent = batch_.submit([&](const QUIC_BUFFER* pair) noexcept {
        return Clock::now() < deadline && QUIC_SUCCEEDED(
            api_->DatagramSend(connection_, pair, 2, QUIC_SEND_FLAG_NONE, &batch_));
      });
      return sent ? Result::queued : Result::dropped;
    } catch (...) {
      return Result::dropped;
    }
  }
};
}  // namespace

std::unique_ptr<QuicPreview> QuicPreview::listen() noexcept {
  try {
    auto sender = std::make_unique<Sender>();
    sender->open();
    return sender;
  } catch (...) {
    return nullptr;  // Optional transport startup must not tear down the owner.
  }
}
}  // namespace easy_debug_bridge
