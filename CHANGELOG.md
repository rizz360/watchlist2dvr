# Changelog

## [0.7.3](https://github.com/rizz360/watchlist2dvr/compare/v0.7.2...v0.7.3) (2026-12-10)


### Bug Fixes

* **matching:** stop unrelated titles matching by substring or suffix ([c3d3a40](https://github.com/rizz360/watchlist2dvr/commit/c3d3a4096036c2a1df16c49d3b00097781f4e4b1))
* **matching:** stop unrelated titles matching by substring or suffix ([11d47e9](https://github.com/rizz360/watchlist2dvr/commit/11d47e9e3a24f073dab0b6bdf9da094b04c29cc3))

## [0.7.2](https://github.com/rizz360/watchlist2dvr/compare/v0.7.1...v0.7.2) (2026-12-07)


### Bug Fixes

* **deps:** patch vulnerable dependencies and move to zod 4 ([653ae19](https://github.com/rizz360/watchlist2dvr/commit/653ae19d8e518ac8cab13f7625d5e34d09c79976))
* **deps:** patch vulnerable dependencies and move to zod 4 ([d906a83](https://github.com/rizz360/watchlist2dvr/commit/d906a83c930eecf20f087c0b4728a560daf7f8d5))
* **imdb:** fall back to the last ratings export on timeout ([3d28584](https://github.com/rizz360/watchlist2dvr/commit/3d28584b3cbfe78b95dab05e13b75fe88a5037dd))
* **imdb:** fall back to the last ratings export on timeout ([eea8d5c](https://github.com/rizz360/watchlist2dvr/commit/eea8d5cfdf4807f21557bcde3f58d82592da2c00))

## [0.7.1](https://github.com/rizz360/watchlist2dvr/compare/v0.7.0...v0.7.1) (2026-12-07)


### Bug Fixes

* **imdb:** get past API 403 and stop using stale exports ([5bcc5f7](https://github.com/rizz360/watchlist2dvr/commit/5bcc5f7685204a4a6c60d26d4c661783136c67d9))
* **imdb:** get past API 403 and stop using stale exports ([dcf21ac](https://github.com/rizz360/watchlist2dvr/commit/dcf21acfbc47e9ac305e918c517c729478beab41))

## [0.7.0](https://github.com/rizz360/watchlist2dvr/compare/v0.6.1...v0.7.0) (2026-12-07)


### Features

* **imdb:** refresh the IMDb session from the dashboard ([c0167d9](https://github.com/rizz360/watchlist2dvr/commit/c0167d9737669e226b86734f67f328b01acb0eaf))
* **imdb:** refresh the IMDb session from the dashboard ([1ad1ad5](https://github.com/rizz360/watchlist2dvr/commit/1ad1ad5e42ca4abc4b12d722cb0f7011c52c4b78))

## [0.6.1](https://github.com/rizz360/watchlist2dvr/compare/v0.6.0...v0.6.1) (2026-09-16)


### Bug Fixes

* **tmdb:** fetch all pages of custom TMDB lists ([516bd20](https://github.com/rizz360/watchlist2dvr/commit/516bd2031e318de09326b68615b08e0997b37476))
* **tmdb:** fetch all pages of custom TMDB lists ([c8c1fbf](https://github.com/rizz360/watchlist2dvr/commit/c8c1fbfc64d82966379fba5a8b332010a1876de2))

## [0.6.0](https://github.com/rizz360/watchlist2dvr/compare/v0.5.0...v0.6.0) (2026-07-10)


### Features

* **web:** dashboard UX improvements ([497f359](https://github.com/rizz360/watchlist2dvr/commit/497f359cabef09d62da2daef4acedf6593a323e4))


### Bug Fixes

* hardening and cleanup ([05c926f](https://github.com/rizz360/watchlist2dvr/commit/05c926f7012971ca30ee1344f484d8491053e421))
* **matching:** try original title in exact/suffix tiers and surface year-mismatch ambiguities ([35f65e7](https://github.com/rizz360/watchlist2dvr/commit/35f65e766d45502acdc377c60549c174116ac205))
* **web:** dashboard bug fixes ([9b42cc3](https://github.com/rizz360/watchlist2dvr/commit/9b42cc30c6bfd9d93a34d7bbf8ff2762b64d8d51))

## [0.5.0](https://github.com/rizz360/watchlist2dvr/compare/v0.4.0...v0.5.0) (2026-06-08)


### Features

* **tvheadend:** align EPG/DVR with JSON API ([5bc53d9](https://github.com/rizz360/watchlist2dvr/commit/5bc53d9291e1aff5b7a284e7fda483991571fbf4))

## [0.4.0](https://github.com/rizz360/watchlist2dvr/compare/v0.3.0...v0.4.0) (2026-05-15)


### Features

* **dvr:** add Jellyfin Live TV scheduling support ([b43e9d6](https://github.com/rizz360/watchlist2dvr/commit/b43e9d6e49fe22425c1e2f954ea5c887e262996a))


### Bug Fixes

* **plex:** send full DVR payload for next airings ([e3b1df5](https://github.com/rizz360/watchlist2dvr/commit/e3b1df5b9864efcd5d29dc745da8d9424e6621a9))
* use correct /Items endpoint for Jellyfin EPG search ([6ed66ab](https://github.com/rizz360/watchlist2dvr/commit/6ed66ab141c85870cbe001a24bcf0fc55e3c44d4))

## [0.3.0](https://github.com/rizz360/watchlist2dvr/compare/v0.2.0...v0.3.0) (2026-04-24)


### Features

* implement automated release workflow using release-please ([4dcca10](https://github.com/rizz360/watchlist2dvr/commit/4dcca10ba478aab0e8fca2f439c14e4e203b8896))


### Bug Fixes

* **web:** add missing &lt;main&gt; tag to restore tab padding ([9408d64](https://github.com/rizz360/watchlist2dvr/commit/9408d646dc3e5f0a1b790e350a6c7eb43208bdd2))
