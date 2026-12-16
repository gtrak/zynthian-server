# Security

## Reporting

Please report suspected vulnerabilities privately via GitHub's **Security → Report a
vulnerability** advisory form for this repository. Include the affected version/commit,
a description, and a minimal reproduction if possible. Do not open a public issue for
undisclosed vulnerabilities.

## Design notes

* The server is intended to run on a trusted local network alongside a Zynthian box.
  It exposes control of the instrument, snapshot persistence and a VNC proxy; treat it
  like any other management interface on your LAN. Do not expose it directly to the
  public internet without a reverse proxy, TLS and authentication in front.
* **No secrets are stored in this repository.** Box hostname/user and passwords are
  supplied through environment variables (`ZHOST`, `ZUSER`, `ZPORT`, `ZPASS`,
  `VNC_PASS`). `VNC_PASS` is mandatory for the VNC proxy and deployment scripts; there is
  no built-in fallback.
* Snapshot names are validated as strict basenames with a fixed extension; traversal and
  symlink escapes are rejected in both the Rust server and the ctrldev driver.
* The GPL addon is a separate executable that listens on a local Unix socket
  (`/run/zynthian-bridge/seq.sock`); protect it with filesystem permissions and do not
  expose the socket to untrusted local users.
* HTTPS is served from the certificate/key files at `WEBUI_TLS_CERT` / `WEBUI_TLS_KEY`
  (defaulting to Zynthian's webconf certificate paths, which are commonly self-signed).
  Replace them with a certificate trusted by your devices if you use the UI over
  untrusted networks; if no certificate is readable the server serves plain HTTP only.
* Report leaked credentials or accidental publication privately so they can be rotated
  and removed.
