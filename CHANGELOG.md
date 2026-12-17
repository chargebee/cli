# Changelog

## [1.5.9](https://github.com/chargebee/cli/compare/v1.5.8...v1.5.9) (2026-12-17)


### Features

* accept operation IDs and SDK spellings as command names, and resolve docs names the same way ([0df50a9](https://github.com/chargebee/cli/commit/0df50a99f26104511b5244227f4d42c7b63e1fbd))
* **docs:** open pages by path or pasted link, and pages the sitemap leaves out ([730ca1b](https://github.com/chargebee/cli/commit/730ca1baf48e9da385e173e5ff0b121fc4279636))


### Bug Fixes

* address review notes on catalog wording, exports and test isolation ([bb806e5](https://github.com/chargebee/cli/commit/bb806e5b2dca88efd655c05d63c8509a6dab3726))
* **cli:** invite a report when a command or docs page doesn't exist ([5b12557](https://github.com/chargebee/cli/commit/5b12557965377189251f858f9072bf604e422797))
* **codegen:** fall back to the operationId when a spec drops a summary ([42c13c7](https://github.com/chargebee/cli/commit/42c13c75c2850c546c5c96b00bc6730d57373150))
* **codegen:** trim stray separators from operation-ID aliases ([7fe255b](https://github.com/chargebee/cli/commit/7fe255b9ecad224e66b05fc16c9b5a1d71acc28c))
* **docs:** report a missing page, not offline, for a known operation; keep Commander tests in integration ([70e3102](https://github.com/chargebee/cli/commit/70e3102d5cafd19fa514cf3b7fb34926321a38b2))
* **skills:** cover dual-mode and unknown catalogs; tolerate unreadable skill folders ([864f0fe](https://github.com/chargebee/cli/commit/864f0fecee6bef85dfad4c3083715e2438ddf495))
* **skills:** have agents report CLI friction as it happens ([5442973](https://github.com/chargebee/cli/commit/5442973b98c2c2d4e8b5fc1856d4385c81e5279d))
* **skills:** keep refreshes safe when files are added or the shipped set changes ([e87a6b7](https://github.com/chargebee/cli/commit/e87a6b73cf5ec165a8ed6ad878a6ed9bb29be730))
* **skills:** organise the skill around the task an agent is doing ([0244a49](https://github.com/chargebee/cli/commit/0244a4986aa99b8912f33128f318c72bcdebeff5))
* **skills:** refresh installed skills when the CLI updates ([2438b54](https://github.com/chargebee/cli/commit/2438b5412eb344df3bfd2eaac0448a7491eb0660))
* **skills:** show agents where to look names up ([df000f8](https://github.com/chargebee/cli/commit/df000f8c6ce03fd1abb5fb25568df87e9242c384))

## [1.5.8](https://github.com/chargebee/cli/compare/v1.5.7...v1.5.8) (2026-12-10)


### Bug Fixes

* **cli:** add shell completion ([b139c38](https://github.com/chargebee/cli/commit/b139c386fc9a7b1ecaaf377f77823fe60eaa3922))
* **cli:** edit the startup file the shell really reads ([b45dc95](https://github.com/chargebee/cli/commit/b45dc953986a6c1f882f9e6fcc949186ed72a376))
* **cli:** harden completion scripts against typed text and --option= words ([c72fe1f](https://github.com/chargebee/cli/commit/c72fe1f0c2980639ae4c4daac34d3536eac15e22))
* **cli:** install Tab completion and keep it current ([cda6a33](https://github.com/chargebee/cli/commit/cda6a33dc5b5416a0ed4ab86d41acaf9f93da36a))
* **cli:** match only a real source of ~/.bashrc, and drop partial backups ([7d22715](https://github.com/chargebee/cli/commit/7d2271551ca44c8fbaaaaec4c490b5ed5c4af818))
* **cli:** never delete an existing backup when its open fails ([5d30a11](https://github.com/chargebee/cli/commit/5d30a111e486f2f17cd338c25d76da8bae663115))

## [1.5.7](https://github.com/chargebee/cli/compare/v1.5.6...v1.5.7) (2026-12-08)


### Bug Fixes

* **listen:** send Basic auth and custom headers to the local handler ([a29f452](https://github.com/chargebee/cli/commit/a29f452ed05cd63605d0641fc744e4beb24735a9))

## [1.5.6](https://github.com/chargebee/cli/compare/v1.5.5...v1.5.6) (2026-12-04)


### Bug Fixes

* **build:** trust the OS certificate store in the standalone binary ([21e00db](https://github.com/chargebee/cli/commit/21e00dbe88959dc3dedd3c20231d3da3a6ac58b5))
* **feedback:** put the heredoc's closing EOF at column one in the help example ([34fda1d](https://github.com/chargebee/cli/commit/34fda1dfbb6147d68093fca5c2b624e68488def8))
* **feedback:** take the message from a prompt or stdin so the shell can't change it ([1ed7665](https://github.com/chargebee/cli/commit/1ed7665e00c14c7787ac90231d2e9cdbd29aae0e))
* listen with event filtering ([ad7443c](https://github.com/chargebee/cli/commit/ad7443cae7ce8def4463b1552569abe587844cda))
* **listen:** add --skip-verify for local HTTPS targets and stop following redirects ([95b796f](https://github.com/chargebee/cli/commit/95b796f204412eb9e148a15e85e535e822df5ade))
* **listen:** pin localhost to loopback, report forward timeouts, and let replay return on the status ([805537a](https://github.com/chargebee/cli/commit/805537a72b2347d70f73c7c2ac128a5a927c85bc))
* **listen:** send local forwards with node:http so --skip-verify works on Node; https for :443 shorthand ([b5ff594](https://github.com/chargebee/cli/commit/b5ff594b8fe367ee51993aef4a54a30fa60a7e30))
* **listen:** start shutdown output on a new line after Ctrl+C ([614c9c6](https://github.com/chargebee/cli/commit/614c9c671a554c5d8f56bf5108430869203a0f7e))

## [1.5.5](https://github.com/chargebee/cli/compare/v1.5.4...v1.5.5) (2026-12-02)


### Bug Fixes

* **cli:** add event replay command ([337e3c8](https://github.com/chargebee/cli/commit/337e3c87aa7ae49f02ede0506ab4c7ab363287e8))
* **cli:** create export temp files exclusively; qualify extension docs ([6711436](https://github.com/chargebee/cli/commit/6711436f491d87dbb236dde3dc2ee364ea0af814))
* **cli:** wait for and download exports ([128862b](https://github.com/chargebee/cli/commit/128862b72ab59de7d3ff47a903d903ff9ebcaee1))

## [1.5.4](https://github.com/chargebee/cli/compare/v1.5.3...v1.5.4) (2026-11-27)


### Bug Fixes

* **cli:** reconcile OpenAPI commands and code-sample generator ([8e0fa46](https://github.com/chargebee/cli/commit/8e0fa463f7d3c1415a852eb4c17bfd8e78d311f7))

## [1.5.3](https://github.com/chargebee/cli/compare/v1.5.2...v1.5.3) (2026-11-23)


### Bug Fixes

* **cli:** add gateway-request-log, gateway-webhook-log and organization-detail commands ([96f7bac](https://github.com/chargebee/cli/commit/96f7bac6c2832e92a86e7a0a28db4bb2f58985aa))
* **cli:** reconcile OpenAPI commands and code-sample generator ([5f80a72](https://github.com/chargebee/cli/commit/5f80a72ebefb6092f343f5e93957c53973145702))
* **listen:** ignore publish replies once shutdown starts ([dfce78c](https://github.com/chargebee/cli/commit/dfce78c1be52c684e8115d827b8b08396456e79d))
* **listen:** report reconnects as reconnected and recover expired sessions ([0ec2e49](https://github.com/chargebee/cli/commit/0ec2e49d9a5749243cd6f5ad7044d3fb795def35))

## [1.5.2](https://github.com/chargebee/cli/compare/v1.5.1...v1.5.2) (2026-11-13)


### Bug Fixes

* **cli:** rename live-site write confirmation flag to --allow-write ([b4eec6f](https://github.com/chargebee/cli/commit/b4eec6fb0989962e2557564e50dba4b06aa97bb7))
* **codegen:** regenerate commands from latest OpenAPI spec ([dd71121](https://github.com/chargebee/cli/commit/dd711216aae6ea3cbb9fd8c6724837173f527438))
* **deps:** bump chargebee to 3.35.0 ([b0be15d](https://github.com/chargebee/cli/commit/b0be15d9e4b7999d9abe0774237ccaed8d28506b))
* **telemetry:** label auth add/switch events with the newly active site ([da82925](https://github.com/chargebee/cli/commit/da829257102232ce135da7af98a2326223e6e0e4))

## [1.5.1](https://github.com/chargebee/cli/compare/v1.5.0...v1.5.1) (2026-11-04)


### Bug Fixes

* **cli:** confirm live-site writes instead of blocking them ([4491ef3](https://github.com/chargebee/cli/commit/4491ef3ea8577b689940545e287481b5e563d886))
* **cli:** exempt PDF download-URL retrieval from the live-site write gate ([3b3878b](https://github.com/chargebee/cli/commit/3b3878b8d27e7771613868242e94e134c78ea901))
* **cli:** treat CI runners as non-interactive for live-site writes ([e1e7a80](https://github.com/chargebee/cli/commit/e1e7a805ae98fa82fbf735c46039b9ed706b3502))
* pin release approval to validated commit ([29dc799](https://github.com/chargebee/cli/commit/29dc799f911177f9531349966fa0efa67a95b801))

## [1.5.0](https://github.com/chargebee/cli/compare/v1.4.2...v1.5.0) (2026-10-29)


### Features

* **openapi:** reconcile generated CLI commands ([f6214f9](https://github.com/chargebee/cli/commit/f6214f948322332c30d3446eb0adfa758861f39d))


### Bug Fixes

* **cli:** reconcile OpenAPI commands and code-sample generator ([e504aec](https://github.com/chargebee/cli/commit/e504aeca4ae24533ef943c96323f3e20853c67ec))
* **openapi:** preserve cached spec provenance ([fdbfdd1](https://github.com/chargebee/cli/commit/fdbfdd1bc1c6da8258e0bb765b1da2c66612d87e))
* **openapi:** use compatible code sample generator ([0af3def](https://github.com/chargebee/cli/commit/0af3def7a4f0e74819c48a8a70f89930aaa4dc77))

## [1.4.2](https://github.com/chargebee/cli/compare/v1.4.1...v1.4.2) (2026-10-12)


### Bug Fixes

* **api:** preserve parameter shapes across CLI inputs ([224ed2f](https://github.com/chargebee/cli/commit/224ed2f2a7e3e6f73c61b89dc8865a3d8ce3d3d5))
* **api:** preserve parameter shapes across CLI inputs ([f871db1](https://github.com/chargebee/cli/commit/f871db114f5857b83b373dc8c5389e61ccb4383b))
* **cli:** normalize generated operation names ([2f03cbe](https://github.com/chargebee/cli/commit/2f03cbe3061be10408f7817620bd7a45b3d442f2))
* **docs:** avoid catalog-mismatched fallback pages ([c05976a](https://github.com/chargebee/cli/commit/c05976ab5fc8ed53625800a4d7f1bea38b680c50))
* **docs:** resolve generated CLI commands by operation ID ([23c6233](https://github.com/chargebee/cli/commit/23c62331b4d569a299e8b5e1aca0cca0010aa7df))
* **install:** prefer active libc when selecting Linux asset ([84975a7](https://github.com/chargebee/cli/commit/84975a7a7029c91412cd82d534b00826cd9767cb))
* **install:** ship and select Linux musl binaries ([809101c](https://github.com/chargebee/cli/commit/809101cea1b09538cd6884a72359ad216cf2deb4))
* **install:** verify binary before replacing installation ([c5551db](https://github.com/chargebee/cli/commit/c5551db28e431b6123b6e521fefa83b327b106ce))

## [1.4.1](https://github.com/chargebee/cli/compare/v1.4.0...v1.4.1) (2026-10-07)


### Bug Fixes

* avoid hanging skill picker in piped installer ([bae6546](https://github.com/chargebee/cli/commit/bae6546d09741717e063bb42c5638fe454cfc343))
* clarify installer consent and test terminal prompts ([4fb1476](https://github.com/chargebee/cli/commit/4fb14768dbe5640e064172fb7b0683f96f20d937))
* **telemetry:** report activation and install context ([b9871b5](https://github.com/chargebee/cli/commit/b9871b57f172ed29249e61166e80ada4ce46f30b))

## [1.4.0](https://github.com/chargebee/cli/compare/v1.4.0...v1.4.0) (2026-10-05)


### Features

* import Chargebee CLI ([4579f76](https://github.com/chargebee/cli/commit/4579f76cfb877e4375ccce2949a008d7ae0955b6))

## Changelog
