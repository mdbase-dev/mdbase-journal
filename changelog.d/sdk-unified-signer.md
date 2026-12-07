## Changed

- Journal's SDK intake accepts Connect's unified npm publisher (`publish-npm.yml`) as well as the legacy `publish-sdk-npm.yml`; the committed receipt selects the rules. A unified SDK must come from exactly `refs/tags/v<version>` with its provenance commit equal to `mdbaseRelease.commit`, and the protocol, UI and i18n must come from the same tag run and commit at the same version. `npm test` adds an offline check of the committed SDK and its members. The unreferenced beta.209–211 SDK originals, the beta.145 protocol and the `ui-dev` UI archive are removed.
