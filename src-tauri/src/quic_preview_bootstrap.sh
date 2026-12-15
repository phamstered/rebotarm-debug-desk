# Local permission for a one-peer UDP offer. This file is never sourced from
# the WebView. Neither the marker nor the SSH values contain shell commands.
unset REBOTARM_QUIC_BIND REBOTARM_QUIC_PEER REBOTARM_LAN_BIND REBOTARM_LAN_PEER
# Only an authenticated preview handshake may request a one-use LAN listener.
# Bridge additionally checks that both addresses are private or link-local.
read -r q_peer q_peer_port q_bind q_port q_extra <<< "${SSH_CONNECTION:-}"
if [[ -z "$q_extra" && "$q_peer" =~ ^[0-9.]+$ && "$q_bind" =~ ^[0-9.]+$ &&
      "$q_peer_port" =~ ^[0-9]+$ && "$q_port" =~ ^[0-9]+$ ]]; then
    export REBOTARM_LAN_BIND="$q_bind" REBOTARM_LAN_PEER="$q_peer"
fi
quic_marker="$HOME/.rebotarm-allow-quic-preview"
if [[ -f "$quic_marker" && -O "$quic_marker" && ! -L "$quic_marker" && ! -s "$quic_marker" &&
      -O "$HOME" && ! -L "$HOME" &&
      -n "$(find "$HOME" -prune ! -perm -020 ! -perm -002 -print)" &&
      -n "$(find "$quic_marker" -type f -perm 0600 -print)" ]]; then
    if [[ -n "${REBOTARM_LAN_PEER:-}" ]]; then
        export REBOTARM_QUIC_BIND="$q_bind" REBOTARM_QUIC_PEER="$q_peer"
    fi
fi;
