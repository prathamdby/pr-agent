# Changelog

The weekly release workflow records every shipped PR Agent release in this file.

## [Unreleased]

## [0.4.0] - 2026-12-29

### Added

- Seed description prompt with changed files ([`b3c1fbc`](https://github.com/prathamdby/pr-agent/commit/b3c1fbcd493191d2fee698f33271b1cfd2d8d5e9))

### Fixed

- Name required relation targets in judgment ([`2f15b50`](https://github.com/prathamdby/pr-agent/commit/2f15b50f78f0df0aea95cc3e31d6f2dbc2cd71fa))
- Limit relation hints to shown inventory rows ([`5d7f939`](https://github.com/prathamdby/pr-agent/commit/5d7f939a3cde88c8f19c76f3d56a0ede11ba2a9f))
- Narrow lease wake to blocked waiters ([`8756d38`](https://github.com/prathamdby/pr-agent/commit/8756d385c20b22919c1d235cfb1f26a62c77ca8d))
- Parse stringified structured tool arguments ([`c9f9067`](https://github.com/prathamdby/pr-agent/commit/c9f9067a2a4c24de99ad06a24d2b37fcb1a746ea))
- Stop retrying denied thread mutations ([`1cb2924`](https://github.com/prathamdby/pr-agent/commit/1cb2924350fcf3926b96e6da47930332ebc4f637))
- Count review publish attempts from zero ([`6afe133`](https://github.com/prathamdby/pr-agent/commit/6afe133753d51c12c549acb1e7734654f0dc194f))
- Enforce workspace, intake, and publish guards ([`c189d36`](https://github.com/prathamdby/pr-agent/commit/c189d36ba310bd97863ced0d8b8233d461b10c9b))
- Redact secrets crossing log scan boundary ([`e7fb23d`](https://github.com/prathamdby/pr-agent/commit/e7fb23d884f9a6a87e9a4f3fb18ef972b9e2fc5b))

### Performance

- Reuse loaded conversation comments ([`d488ef5`](https://github.com/prathamdby/pr-agent/commit/d488ef5409199612c628ef5fb1c5b4379363ee28))
- Skip unchanged CI cell version rewrites ([`7d50183`](https://github.com/prathamdby/pr-agent/commit/7d501832105d5df205145bc45327e4ec2ada8e36))
- Wake queued lease waiter on release ([`65be939`](https://github.com/prathamdby/pr-agent/commit/65be939b712358272e9d456da32e88a298fba59c))
- Sequence backend tests after preflight ([`384ef9d`](https://github.com/prathamdby/pr-agent/commit/384ef9d06cc736ec60aaff456b87dc440e261c1e))
- Split unit tests into a CI job ([`48365a3`](https://github.com/prathamdby/pr-agent/commit/48365a3510a68f7b8ba5b390a0d41a4e16dbd755))
- Skip CI work for unseeded no-PR heads ([`6030cc0`](https://github.com/prathamdby/pr-agent/commit/6030cc08d8c42bf0b9b0714317d1b9e9791ab76d))
- Skip prior-feedback reads on first reviews ([`c0bc10d`](https://github.com/prathamdby/pr-agent/commit/c0bc10d893e4fdd00c53d88945311738568d422d))
- Skip review list when records cover it ([`37a8b7c`](https://github.com/prathamdby/pr-agent/commit/37a8b7cd13e6b269db1f0300e2fed790efeb680c))
- Reuse thread snapshots for finding threads ([`a519437`](https://github.com/prathamdby/pr-agent/commit/a519437df6860dfa5f7adfdbd7cf9324a8e60202))
- Tune unused pg-boss timers ([`2d38eea`](https://github.com/prathamdby/pr-agent/commit/2d38eea50c581ab286e4c8d662fc3a72197b3592))
- Batch queue diagnostics stats queries ([`45b8fb2`](https://github.com/prathamdby/pr-agent/commit/45b8fb2d450d1bbd6e4331f131deb1290f566c61))
- Skip no-op verification failure clear ([`a975db0`](https://github.com/prathamdby/pr-agent/commit/a975db0ba66a700c7afe7714fa36f697b5319886))
- Skip report outcome head fetch ([`f837937`](https://github.com/prathamdby/pr-agent/commit/f8379379adad15ca751fbe600185772083dcc63a))
- Gate verification clear on active signal ([`3859bcd`](https://github.com/prathamdby/pr-agent/commit/3859bcd681b91ef73c26079debcd94fdc2bdf944))
- Batch and skip CI listing source writes ([`654d2ce`](https://github.com/prathamdby/pr-agent/commit/654d2cea93eda37f0cf8b8e9b0b559279f3ffa35))

### Maintenance

- Drop duplicate site checks from check legs ([`0423f7e`](https://github.com/prathamdby/pr-agent/commit/0423f7e9164a84b6f26f8fb98f26f9dd0f141610))
- Parallelize backend checks ([`0096787`](https://github.com/prathamdby/pr-agent/commit/0096787342f8886580e31933b81d8907c235946c))

### Documentation

- Note skipped CI cell version rewrites ([`5fd998a`](https://github.com/prathamdby/pr-agent/commit/5fd998a08ce6f7cf325c5cefb30fb9e28a051f6a))

## [0.3.0] - 2026-12-22

### Upgrade notes

- Grant the GitHub App Contents write and accept it on each installation so verification can resolve and reopen finding threads ([`2beeefb`](https://github.com/prathamdby/pr-agent/commit/2beeefb4d52ae74a6458164de75d12030be854cb))
- A set POSTHOG_PROJECT_TOKEN now also sends web and worker logs, billed by volume. An empty token still sends nothing ([`af2fc6e`](https://github.com/prathamdby/pr-agent/commit/af2fc6eb5dec1a9cd20f203ce1fe374553ec1a19))
- New database migrations:
  - `049_verdict_projections.sql`
  - `050_triage_artifact_kind.sql`
  - `051_validate_triage_artifact_kind.sql`

### Added

- Harden telemetry redaction and warnings ([`313a411`](https://github.com/prathamdby/pr-agent/commit/313a41109659554b0faf9fcd3421c74173b4a677))
- Rebuild site on the redact stack ([`8da3fb7`](https://github.com/prathamdby/pr-agent/commit/8da3fb728b71320998030a64902874a6bd62b2c6))
- Add durable kernel and verdict outbox ([`a2d26cb`](https://github.com/prathamdby/pr-agent/commit/a2d26cbc8a4d5ee897efa5ae2520d9efc37cb2dd))
- Cut over description and ask executors ([`3c5b2d9`](https://github.com/prathamdby/pr-agent/commit/3c5b2d9a1cae2ab5964fcea53883a4af98ccdd86))
- Separate review produce commit and project ([`7c1d3a9`](https://github.com/prathamdby/pr-agent/commit/7c1d3a95627e5e98b0c5b74f6f6d112973e423c0))
- Cut over verification to phased kernel ([`16f56bb`](https://github.com/prathamdby/pr-agent/commit/16f56bb0a87de1605c98dc6d879f3092f8db9f0c))
- Cut over triage executor to phased kernel ([`35aacde`](https://github.com/prathamdby/pr-agent/commit/35aacdee69c39cb1ca3bdde2860e70e62f3470ff))
- Send web and worker logs to PostHog ([`af2fc6e`](https://github.com/prathamdby/pr-agent/commit/af2fc6eb5dec1a9cd20f203ce1fe374553ec1a19))

### Fixed

- Drain ticks and await symbol index in review ([`4746ff0`](https://github.com/prathamdby/pr-agent/commit/4746ff074307d50abb2eaa8e3a1a2e7d3dbec536))
- Bound policy cache and harden ci downloads ([`102819c`](https://github.com/prathamdby/pr-agent/commit/102819c0f3fead53033f5a709741ea421868d2f0))
- Avoid spread push and strengthen tests ([`2ccee87`](https://github.com/prathamdby/pr-agent/commit/2ccee87112beaa6e5ca0d0e6e00260ad91f4fcc5))
- Run concurrent index migrations safely ([`adb96aa`](https://github.com/prathamdby/pr-agent/commit/adb96aa066aafa6cb29773393cc2a23ab93986b3))
- Harden migration parser and index errors ([`1be7255`](https://github.com/prathamdby/pr-agent/commit/1be7255a6ca9896cea07bbe2ad40f0166d2cfe48))
- Build pg-boss indexes concurrently ([`f9e6f23`](https://github.com/prathamdby/pr-agent/commit/f9e6f23b1fdf938224a98740078090bbca37b1c8))
- Point site SEO at the new Vercel origin ([`c3d7a0b`](https://github.com/prathamdby/pr-agent/commit/c3d7a0b87cf1ed963cf6319e1a0239ed76653f25))
- Restore trace tokens and octokit hook ([`36f014f`](https://github.com/prathamdby/pr-agent/commit/36f014fa8ea4901990cc80d2b34faecf24556e20))
- Preserve trace keys and retry guards ([`1a71b55`](https://github.com/prathamdby/pr-agent/commit/1a71b55a05a8bbc570555bdcfca29f342d9d0890))
- Align trace redaction, throws, and docs ([`30a2ae7`](https://github.com/prathamdby/pr-agent/commit/30a2ae7e82210ed8b7610d6230850fe29a6a530c))
- Scope trace key preservation and stamp llms ([`b44569f`](https://github.com/prathamdby/pr-agent/commit/b44569f34d7ddf8b1898781c2babec767d3de9f1))
- Wait on pg tcp and align retry status ([`8e72402`](https://github.com/prathamdby/pr-agent/commit/8e724027e44723765b5ac26d93b7f2e9ac77634a))
- Restore site AEO parity and pixel fidelity ([`6b35168`](https://github.com/prathamdby/pr-agent/commit/6b3516893ed1d4b7bbfda888a1de1418f15f8422))
- Harden Bun canary install policy ([`407d1e3`](https://github.com/prathamdby/pr-agent/commit/407d1e3a171f45cf18c78f247699ef35c27b0094))
- Run Vercel Bun setup from script ([`7d960a0`](https://github.com/prathamdby/pr-agent/commit/7d960a0468cacaf29ecab95d2952b3c69681e694))
- Repair site SEO, HEAD, and caching ([`a14537b`](https://github.com/prathamdby/pr-agent/commit/a14537b22c171a77838789788b2b9e8c876422ea))
- Keep robots directives live ([`a2419b4`](https://github.com/prathamdby/pr-agent/commit/a2419b4d4a6a95d0924460cadfbf25e1ced5fbc6))
- Isolate Pi session history per send ([`07042d3`](https://github.com/prathamdby/pr-agent/commit/07042d394a4c2140b03f9e54e5ccb4e2503236c5))
- Resend PR context after failed recon ([`ae03e06`](https://github.com/prathamdby/pr-agent/commit/ae03e06dc74b8929f505b907d3d74e9516daf29f))
- Track all landing build inputs in dates ([`06bbbaa`](https://github.com/prathamdby/pr-agent/commit/06bbbaa36fe1bd1e02f8c44dbe0bac9e5ba19f4d))
- Harden verdict outbox recovery and budgets ([`53aa986`](https://github.com/prathamdby/pr-agent/commit/53aa986d3477cd13fdcc912af0667d60b4c244c6))
- Publish review event despite check errors ([`f4210c3`](https://github.com/prathamdby/pr-agent/commit/f4210c3866b133091c2ae10df8dde55acfbb574b))
- Sweep verdicts when check listing fails ([`dd25543`](https://github.com/prathamdby/pr-agent/commit/dd2554359d82cf8e68c8f5981a27a5f54cbc45b3))
- Keep legacy artifacts and ask abort checks ([`2103f77`](https://github.com/prathamdby/pr-agent/commit/2103f7752be2e471087a1703ff4d3026906ebf79))
- Defer provisional review verdicts and test ([`604e71e`](https://github.com/prathamdby/pr-agent/commit/604e71ea22e4af61e802a228a923c5b30765fad8))
- Avoid nested thread lock on verdict sweep ([`2e28742`](https://github.com/prathamdby/pr-agent/commit/2e28742e0e17af518d46eba6a0890a9aa1754ec3))
- Keep review progress ticks while planning ([`3accfe9`](https://github.com/prathamdby/pr-agent/commit/3accfe942bc3c4a4852e143338fc7b528961f00b))
- Settle receipt verdict before cleanup ([`239b5e9`](https://github.com/prathamdby/pr-agent/commit/239b5e904d608402b25e83a02098a94d9ce0a321))
- Persist verification verdict state and retry ([`d253fd2`](https://github.com/prathamdby/pr-agent/commit/d253fd2d61b24a9b1f9c62cdaca24c9521fa8b01))
- Sweep verification verdicts via reviews ([`3a149f1`](https://github.com/prathamdby/pr-agent/commit/3a149f1553507a7cac161607e1fecb490e5b5cff))
- Harden phased triage replay and tests ([`fa58bdf`](https://github.com/prathamdby/pr-agent/commit/fa58bdf8523ec1011a2e14dc16957e231cc28a75))
- Block literal secrets in triage patch gate ([`5d343d2`](https://github.com/prathamdby/pr-agent/commit/5d343d25a0190c488aece5f602cfc4fb60c209a5))
- Keep triage replay intact and skip secrets ([`87cf546`](https://github.com/prathamdby/pr-agent/commit/87cf5469c128059bb05008a41518d0164c0122d6))
- Declare a tool on every model request ([`beff99d`](https://github.com/prathamdby/pr-agent/commit/beff99d30b727b1ba39aecbbf2a50a36d03e34df))
- Let budgeted judgment turns publish ([`fc07c74`](https://github.com/prathamdby/pr-agent/commit/fc07c749390985505ff775b74eade2ff222e4898))
- Ask for the grant that resolves threads ([`2beeefb`](https://github.com/prathamdby/pr-agent/commit/2beeefb4d52ae74a6458164de75d12030be854cb))
- Stop repairing after a failed model send ([`48ade04`](https://github.com/prathamdby/pr-agent/commit/48ade04a15080e16bb1c33a3db5079477e9e3ac4))
- Tell the model each submission text limit ([`9aaf91a`](https://github.com/prathamdby/pr-agent/commit/9aaf91a8fc9fdcac28ea63c22bb52cc29892d852))
- State the codemode nested call limit ([`fad0fcf`](https://github.com/prathamdby/pr-agent/commit/fad0fcf70bd2dbf46bf83c75b2dcc04083e52050))
- Record why tools and specialists fail ([`cd422da`](https://github.com/prathamdby/pr-agent/commit/cd422da5ae44d6d49cd85e23127c99f640a36304))
- Survive searches with huge match counts ([`b77aee5`](https://github.com/prathamdby/pr-agent/commit/b77aee5a6bff7f068fb75ce5666c7e4d3a54df54))
- Keep pg-boss open until handlers finish ([`3dd0877`](https://github.com/prathamdby/pr-agent/commit/3dd0877f09b1193b239c843204fd731cc876c743))
- Say why jobs died and warn once ([`dcc078a`](https://github.com/prathamdby/pr-agent/commit/dcc078a28ad0227442f59a82d6c8a7878862a10d))
- Bound the memory of queued log lines ([`bb4bae6`](https://github.com/prathamdby/pr-agent/commit/bb4bae6db9ea89959e9524c4692fbb13362237ee))

### Performance

- Cut workspace setup and review tick latency ([`04f2d79`](https://github.com/prathamdby/pr-agent/commit/04f2d79da5bc418efcc93151c4e12af8afbac071))
- Cache model and policy loads and overlap IO ([`466b545`](https://github.com/prathamdby/pr-agent/commit/466b545dfa020f6f37327edae0ca1e7b5f4602f5))
- Batch cancel polls and parallelize chmod ([`43ffdbb`](https://github.com/prathamdby/pr-agent/commit/43ffdbb57f55d5fc476cbbea9c15916b04c67a3b))
- Replace reasoning discipline guidance ([`524612c`](https://github.com/prathamdby/pr-agent/commit/524612c86c13a22c34f0a78e4519e5dbbcde4818))

### Changed

- Build site content revisions ([`60e0a33`](https://github.com/prathamdby/pr-agent/commit/60e0a33ecf7c2b0062e7c74b4790a191f1086401))
- Generate settings and feature surfaces ([`3131c1b`](https://github.com/prathamdby/pr-agent/commit/3131c1b1ca2bd75c60f661a7c8136e65273971e7))
- Generate site agent surfaces ([`405595f`](https://github.com/prathamdby/pr-agent/commit/405595fbc59b5058acc724dddbedeb4058621833))
- Unify site route manifest and dispatcher ([`3750139`](https://github.com/prathamdby/pr-agent/commit/3750139033f17a96b723dd2ce567eb250fab633f))
- Add Vite dev route parity and HTML shell ([`1769c87`](https://github.com/prathamdby/pr-agent/commit/1769c8724e1cf306ab61074c9e0a05de16b09137))
- Drop verification transact shim ([`1e2a0fa`](https://github.com/prathamdby/pr-agent/commit/1e2a0fa326cb6f6b310732af88266e29c56900c0))
- Drop triage transact shim ([`bef4045`](https://github.com/prathamdby/pr-agent/commit/bef4045af85b66d179fb792af93e9e3a5f69aecd))

### Maintenance

- Bump site stack to latest stable releases ([`970a2f5`](https://github.com/prathamdby/pr-agent/commit/970a2f53cc4535bf3b3e59f92d63b99b3c59e630))
- Upgrade site to Bun 1.5.0 stable ([`365f26c`](https://github.com/prathamdby/pr-agent/commit/365f26ce7bcb79dac5cb81f1694ff082c060961f))

### Documentation

- Catalogue partition reconcile pass cap ([`6192ac5`](https://github.com/prathamdby/pr-agent/commit/6192ac5ea367db55791e7076079915923d80c3e3))
- Correct landing runtime and validator notes ([`2484c80`](https://github.com/prathamdby/pr-agent/commit/2484c8045390fc2f380ec8132377103176b1f9d4))
- Name the verdict outbox users ([`e36899e`](https://github.com/prathamdby/pr-agent/commit/e36899e3e215632adc6e2e02639188a40debb486))

## [0.2.0] - 2026-12-17

### Added

- Expose package version in logs and image ([`fe9d751`](https://github.com/prathamdby/pr-agent/commit/fe9d7517ef48ff008bfc98fbb007a7575ac7acc3))

### Documentation

- Add release, security, and community docs ([`167767c`](https://github.com/prathamdby/pr-agent/commit/167767c32834539dc9b6587ade11f4b3892e50dc))
- Tighten release docs and PR template ([`cee4094`](https://github.com/prathamdby/pr-agent/commit/cee409451207aeced863cc973eaf0043b6f27578))

[Unreleased]: https://github.com/prathamdby/pr-agent/compare/v0.4.0...main
[0.4.0]: https://github.com/prathamdby/pr-agent/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/prathamdby/pr-agent/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/prathamdby/pr-agent/compare/357f07cb5073219196c1f6846ecf83387f23c711...v0.2.0
