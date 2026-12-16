# Routing fixtures

Neutral routing cases for the notification policy tree (#575, `itest:routing-parity`, T16 §4.8):
each file is `{source: "captured", tree, cases: [{labels, expect: [{ref, routeNames, groupLabels,
groupWaitMs, groupIntervalMs, repeatIntervalMs}]}]}`. `tree` is a policy in the API's JSON form;
`routeNames` are the names of the matched node's path below the root (`[]` for the root); `ref`
is the receiver reference (`@default` for the default contact point). The inhibition files
(`14-…` to `17-…`, #635) add `inhibitRules` to the tree and, per case, `active` (the source alerts'
label sets) and `inhibitedBy` (the name of the first inhibiting rule, or `null`); a case's
`labels` are the target's. The trees set the root's
`groupBy` and timings, and use `groupBy: []` only on the root, so the cases do not depend on
defaults.

The expectations were captured once by running the reference routing semantics over these trees
and label sets, and are stored as data: they are never regenerated from this repository's code.
`TestFixturesNotGenerated` (`server/internal/alerting/policy`) checks every file against its
SHA-256 below; `TestRoutingFixtures` routes every case through `Compiled.Route` and checks
`Compiled.Inhibits` over its sources, and the `itest:routing-parity` itest delivers them through
the dispatcher (an inhibited case: no job).

| File | SHA-256 |
|---|---|
| `01-flat.json` | `7c980f33f674fcbd2bfd84c95990079da913493e4c465efc623698a0271861d4` |
| `02-continue.json` | `73af96ad13dd72bfa3006a33a743a421420e04d8f385883541ed8f0d1893cdc1` |
| `03-nested.json` | `e4cc88a4516a86aabdffe2e6878d3d169ff5c400f4576edb519fb5616800febd` |
| `04-negative.json` | `9aee8457ad2cbae2478da397672d27019f223b27363fb1c5acd6c3018eeea69b` |
| `05-group-all.json` | `a0cea5ca6bec01dd7b91ba0764ebbf650e457300a30fa50576bb258dc64be859` |
| `06-root-one-group.json` | `b43d3cd3d919db46031e4d8225fa17a9c7716552fb8d0542602f16c9621edb55` |
| `07-duplicates.json` | `7294d0361f6c26da04caa5c982b493bcb1116a854a69bb0e615f12619cde4f33` |
| `08-timings.json` | `e6e812f5b844c3d74033565a30fa58adf5f9bd94b1d96f7faa5792ba3d26d0a2` |
| `09-deep.json` | `ffcadf886c147ec8b4031b38bd247a0466c183338e9fe58ba84a1dcd86a73ffa` |
| `10-regex.json` | `f46a7e54712693549fffeaa89a803c6186b8609ec0b5d145e52f426b27bce79d` |
| `11-root-only.json` | `b8b11c065734fa281113f7f3e34057ae653ac8f8759860404bb86f8bff9e790e` |
| `12-many.json` | `777cdf282d007e8bd638b28bf8fd7458bf21312580dd79f4fe388e44f140ebef` |
| `13-absent-groupby.json` | `97b3f044bbcbe54a2272b3312482a934c3bda0901515e90a715aac611a2c3d29` |
| `14-inhibit-equal.json` | `14dc66c3559b2f0a800d264671d450f42e4c5b48bfe5c0bc2f84be0eaff8d6a2` |
| `15-inhibit-two-sided.json` | `0eb9d2652c495162a9453ffc396f691a081b82ef595fe18bde57c0baaa7a04b5` |
| `16-inhibit-multi.json` | `afe215a1e37b8a1fc4b44e38e8170596a50eeacdf819dd8371e4a0952a0d2c48` |
| `17-inhibit-regex.json` | `b5ffac3efb5a59a3a9f8f19d5b8faa08aa7800fe98364a45d709e35be283b375` |
