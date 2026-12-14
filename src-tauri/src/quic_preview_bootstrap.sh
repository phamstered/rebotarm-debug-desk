# Local permission for a one-peer UDP offer. This file is never sourced from
# the WebView. Neither the marker nor the SSH values contain shell commands.
unset REBOTARM_QUIC_BIND REBOTARM_QUIC_PEER
quic_marker="$HOME/.rebotarm-allow-quic-preview"
if [[ -f "$quic_marker" && -O "$quic_marker" && ! -L "$quic_marker" && ! -s "$quic_marker" &&
      -O "$HOME" && ! -L "$HOME" &&
      -n "$(find "$HOME" -prune ! -perm -020 ! -perm -002 -print)" &&
      -n "$(find "$quic_marker" -type f -perm 0600 -print)" ]]; then
    read -r q_peer q_peer_port q_bind q_port q_extra <<< "$SSH_CONNECTION"
    if [[ -z "$q_extra" && "$q_peer" =~ ^[0-9.]+$ && "$q_bind" =~ ^[0-9.]+$ &&
          "$q_peer_port" =~ ^[0-9]+$ && "$q_port" =~ ^[0-9]+$ ]]; then
        export REBOTARM_QUIC_BIND="$q_bind" REBOTARM_QUIC_PEER="$q_peer"
    fi
fi;
