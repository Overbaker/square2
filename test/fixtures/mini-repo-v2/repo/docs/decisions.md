# Decisions

<a id="s2-dep-no-vendor"></a>
## S2-DEP-NO-VENDOR

Application code does not import vendor SDKs.

<a id="s2-lint-no-console"></a>
## S2-LINT-NO-CONSOLE

Application code logs through the logger, not the console.

<a id="s2-py-banned-import"></a>
## S2-PY-BANNED-IMPORT

Python code uses the shared http client.

<a id="s2-route-lanes"></a>
## S2-ROUTE-LANES

Every published (message, lane) pair has a router entry.

<a id="s2-suppress-bare"></a>
## S2-SUPPRESS-BARE

Every suppression says why.

<a id="s2-suppress-unregistered"></a>
## S2-SUPPRESS-UNREGISTERED

A suppression is registered as an exception.
