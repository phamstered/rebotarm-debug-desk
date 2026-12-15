#pragma once
#include <boost/asio.hpp>
#include <boost/beast/http.hpp>
#include <boost/beast/websocket.hpp>
#include <boost/uuid/random_generator.hpp>
#include <boost/uuid/uuid_io.hpp>
#include <openssl/core_names.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <netinet/tcp.h>
#include <array>
#include <atomic>
#include <cstdlib>
#include <memory>
#include <poll.h>
#include <string>

namespace easy_debug_bridge {

// One short-lived listener per authenticated preview attachment. This socket
// is never registered with BridgeNode and has no path to the command parser.
class LanPreview {
  using Tcp = boost::asio::ip::tcp;
  using Address = boost::asio::ip::address_v4;
  using Error = boost::system::error_code;
  Tcp::acceptor listener_;
  Address peer_;
  std::array<unsigned char, 32> key_{};
  std::unique_ptr<EVP_MAC, decltype(&EVP_MAC_free)> algorithm_{
      EVP_MAC_fetch(nullptr, "HMAC", nullptr), EVP_MAC_free};
  std::unique_ptr<EVP_MAC_CTX, decltype(&EVP_MAC_CTX_free)> mac_{
      algorithm_ ? EVP_MAC_CTX_new(algorithm_.get()) : nullptr, EVP_MAC_CTX_free};
  uint64_t sequence_ = 0;
  const std::string ticket_ = boost::uuids::to_string(boost::uuids::random_generator()());

  static bool address(const char* key, Address& out) {
    const auto value = std::getenv(key);
    if (!value) return false;
    Error ec;
    out = boost::asio::ip::make_address_v4(value, ec);
    if (ec) return false;
    const auto n = out.to_uint();
    return (n >> 24) == 10 || (n >> 20) == 0xac1 || (n >> 16) == 0xc0a8 ||
           (n >> 16) == 0xa9fe || n == 0x7f000001;
  }

  LanPreview(Tcp::socket& local, Address bind, Address peer)
      : listener_(local.get_executor(), Tcp::endpoint(bind, 0), false), peer_(peer) {
    listener_.non_blocking(true);
  }

 public:
  using Stream = boost::beast::websocket::stream<Tcp::socket>;

  static std::unique_ptr<LanPreview> offer(Tcp::socket& local) {
    Address bind, peer;
    if (!address("REBOTARM_LAN_BIND", bind) || !address("REBOTARM_LAN_PEER", peer) ||
        bind.is_loopback() != peer.is_loopback()) return {};
    try {
      auto result = std::unique_ptr<LanPreview>(new LanPreview(local, bind, peer));
      if (!result->mac_ || RAND_bytes(result->key_.data(), result->key_.size()) != 1) return {};
      return result;
    } catch (const boost::system::system_error&) {
      return {};  // Interface went away. Keep the negotiated tunnel.
    }
  }

  std::string json() const {
    const auto endpoint = listener_.local_endpoint();
    constexpr char digits[] = "0123456789abcdef";
    std::string hex;
    for (auto b : key_) { hex += digits[b >> 4]; hex += digits[b & 15]; }
    return "{\"endpoint\":\"" + endpoint.address().to_string() + ":" +
           std::to_string(endpoint.port()) + "\",\"token\":\"" + ticket_ +
           "\",\"mac_key\":\"" + hex + "\"}";
  }

  // Authenticate plaintext without another copy of the frame. The opcode
  // and sequence are covered, and the session key never travels on this socket.
  using Prefix = std::array<unsigned char, 41>;
  bool sign(Prefix& prefix, uint8_t opcode, const void* data, size_t size) {
    if (++sequence_ == 0) return false;
    prefix[0] = opcode;
    for (int i = 0; i < 8; ++i) prefix[8-i] = uint8_t(sequence_ >> (i*8));
    char digest[] = "SHA256";
    OSSL_PARAM params[] = {
        OSSL_PARAM_construct_utf8_string(OSSL_MAC_PARAM_DIGEST, digest, 0),
        OSSL_PARAM_construct_end()};
    size_t length = 0;
    return EVP_MAC_init(mac_.get(), key_.data(), key_.size(), params) == 1 &&
           EVP_MAC_update(mac_.get(), prefix.data(), 9) == 1 &&
           EVP_MAC_update(mac_.get(), static_cast<const unsigned char*>(data), size) == 1 &&
           EVP_MAC_final(mac_.get(), prefix.data() + 9, &length, 32) == 1 && length == 32;
  }

  // The session watchdog watches the accepted FD even during the HTTP read.
  // The FD stays owned by 'stream' until the watchdog has joined.
  bool accept(Stream& stream, std::atomic<int>& descriptor, const std::atomic<bool>& open) {
    namespace beast = boost::beast;
    pollfd fd{listener_.native_handle(), POLLIN, 0};
    if (::poll(&fd, 1, 1500) <= 0 || !(fd.revents & POLLIN) || !open) return false;
    Error ec;
    Tcp::endpoint remote;
    auto& tcp = stream.next_layer();
    listener_.accept(tcp, remote, ec);
    if (ec || remote.address() != peer_) return false;
    listener_.close(ec);
    descriptor.store(tcp.native_handle());
    if (!open) return false;
    tcp.set_option(Tcp::no_delay(true), ec);
    if (ec) return false;
    tcp.set_option(boost::asio::socket_base::send_buffer_size(262144), ec);
    if (ec) return false;
    // An unreachable reader must also expire when the output queue is full
    // and the writer skips frames before arming its normal deadline.
    tcp.set_option(boost::asio::socket_base::keep_alive(true), ec);
    if (ec) return false;
    const int idle = 3, interval = 1, retries = 3, timeout_ms = 5000;
    const auto set = [&](int opt, int value) {
      return ::setsockopt(tcp.native_handle(), IPPROTO_TCP, opt, &value, sizeof(value)) == 0;
    };
    if (!set(TCP_KEEPIDLE, idle) || !set(TCP_KEEPINTVL, interval) ||
        !set(TCP_KEEPCNT, retries) || !set(TCP_USER_TIMEOUT, timeout_ms)) return false;
    beast::flat_buffer buffer;
    beast::http::request<beast::http::empty_body> request;
    beast::http::read(tcp, buffer, request, ec);
    if (ec || buffer.size() || !beast::websocket::is_upgrade(request) ||
        request.count(beast::http::field::origin) || request.target() != "/lan/" + ticket_)
      return false;
    stream.accept(request, ec);
    if (ec || !open) return false;
    stream.text(true);
    const std::string ack = R"({"op":"lan_preview_attached"})";
    stream.write(boost::asio::buffer(ack), ec);
    return !ec && open;
  }
};

}  // namespace easy_debug_bridge
