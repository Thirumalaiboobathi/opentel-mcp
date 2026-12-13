# ADR 036: Caller identity hash on audit events (opt-in)

**Status:** Accepted (core 0.19.0, Python 0.3.0).

## Decision

`callerIdentity: { enabled: true, salt: "<secret>", source?: "jwt-sub" | "client-id" | (ctx) => string }`
(Python: `caller_identity`). Off by default. When on, `mcp.audit.sensitive_call` gains `mcp.caller.id_hash`:
lowercase hex `sha256(salt + ":" + subject)`, where `salt` and `subject` are UTF-8.

* The subject is the JWT `sub` claim (default) or a client id the host provides (`source`), taken from the
  request's auth info (`extra.authInfo.clientId` / `extra.authInfo.extra.sub`, or `extra.authInfo.token`'s
  payload `sub`, decoded without verification; the host's auth layer owns verification).
* The token, the raw subject and every other claim are never stored or exported. Nothing is logged on failure
  except one generic warning.
* No salt: the option refuses to enable and logs one warning. Empty/absent subject: no attribute.
* JS and Python produce identical hashes for identical input (fixtures in `caller-hash.json`).

The hash is a pseudonym, not anonymization: anyone holding the salt can confirm a guess.
