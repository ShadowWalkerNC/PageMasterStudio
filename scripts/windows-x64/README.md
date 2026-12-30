# Windows x64 release 0.1.0

The offline application is compiled from the repository root and src-tauri. The installer is separate. The published installer uses this NSIS script, not Tauri's default bundle generator.

1. Use an x64 Windows MSVC toolchain, Rust, Node and npm. Run `npm ci`, `npm run check` and `npm run build`. Use a release workspace without personal identifiers. Remap the home, Cargo and project path prefixes to /build, /cargo and /src in rustc. The release used one job, disabled incremental compilation and no release debug info.
2. In src-tauri with the locked dependencies cached, run `cargo build --release --locked --offline --jobs 1 --bin pagemaster --bin pagemaster-cli`. Check for private paths and secrets. Compiler versions and build paths can change output hashes.
3. For the exact release, assemble the 20 files in PAYLOAD-PIN-PROPOSAL.json in a separate staging folder. Copy the contents of payload, the root LICENSE-MIT, src-tauri/kokoro-setup and src-tauri/icons/icon.ico as PageMasterStudio.ico. Use pagemaster.exe as PageMasterStudio.exe and include pagemaster-cli.exe. Use the complete Apache license text shipped here. The older root notice is incomplete. The project license remains MIT OR Apache-2.0.
4. Include THIRD_PARTY_LICENSE_TEXTS.zip and MPL-SOURCES.zip from the verified release payload. The latter contains five unmodified registry archives with hashes listed in MPL-SOURCE-ACCESS.md. Never substitute model data, local books, browser profiles or credentials.
5. Verify the payload with preflight.ps1 using -Payload, -Lock, -ExpectedLockSha256, -Icon and -Compiler. The lock digest is `587eafe9f984a99ffd0e0fab506cdea1a437567b88179499b8175741ef31a835`. Stop on mismatch. A different build requires its own reviewed manifest.
6. Use NSIS 3.13 makensis with defines REVIEWED_PAYLOAD=windows-x64-exact-pin, PAYLOAD_ROOT, OUTPUT_FILE and BRAND_ICON set to the verified absolute paths, and compile PageMasterStudio.nsi. Extract the result separately, compare all 20 hashes and verify x64 resources and version. This process does not sign or install anything.

The public installer SHA-256 is `34acf901e778384001a70f58065b12799fbacacb1db866dfe4b93762cb580bba`. See [release metadata](../../server/release-meta.json).
