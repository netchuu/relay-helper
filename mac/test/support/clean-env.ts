// A Relay-hosted terminal sets these; tests must not inherit them.
for (const name of ["RELAY_PTY", "RELAY_PTY_TOKEN", "RELAY_INTERNAL", "RELAY_NO_WRAP", "RELAY_CLAUDE_BIN"]) {
  delete process.env[name];
}
