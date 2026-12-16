# VC Pages

A static, peer-to-peer voice and chat client. Create a room and share its PeerJS
room code, or join with a code from another user. Room peers can talk, send
text messages, and transfer files of any type.

## Run locally

Serve this directory over HTTP (for example, `python3 -m http.server 8000`) and
open it in a modern browser. Microphone and direct-to-disk file access require a
secure context such as `localhost` or HTTPS. PeerJS uses its public signaling
service to establish connections; voice, text, and file data are sent between
the connected browsers.

Files are sent in acknowledged chunks, without an application-level file-size
limit. Browsers that support the File System Access API can save incoming files
directly to disk; other browsers assemble the file in memory and are subject to
their own memory and storage limits. The receiving peer must accept each file.
Peer-to-peer transfer requires both users to stay connected until it completes.

## Deploy

The `Deploy static site to GitHub Pages` workflow publishes the root directory
to GitHub Pages when changes are pushed to `main`, or when manually run. Enable
GitHub Pages for the repository with **GitHub Actions** as the build and
deployment source.
