# PNK Airdrop Snapshot Generator

This utility generates the monthly snapshots for the PNK airdrop — one per chain, containing every
juror's claimable amount as a merkle tree — pins them to IPFS, and prints the transactions that
seed the drops on-chain.

The run happens on GitHub: on the 1st of each month the
[Monthly Snapshot workflow](../.github/workflows/monthly-snapshot.yml) runs for the month that just
closed, checks what it published, and says in Slack how it went and what to do next. The run's page
shows the results (supply and KIP-86 figures, reward, IPFS URLs) and keeps the snapshot files. The
workflow can also be dispatched by hand, which
is what to do when the schedule didn't fire. The credentials come from the repository's Actions
secrets: the [.env.example](.env.example) names except `SUBGRAPH_KLEROS_DISPLAY_MAINNET`, whose
public URL is set in the workflow itself, plus `SLACK_WEBHOOK_URL` for the message. Everything
under [After the run](#after-the-run) stays manual, starting from the Slack message.
Running locally as described below still works and shares nothing with the workflow except the
secrets' values. See [Automation](#automation).

Jurors claim against the snapshots listed in
[kleros/court's `snapshots.json`](https://github.com/kleros/court/blob/master/src/assets/snapshots.json),
which the Court frontend serves at
[`https://court.kleros.io/snapshots.json`](https://court.kleros.io/snapshots.json) — a run is not
live until that file lists its IPFS URLs (see [After the run](#after-the-run)).

The month, once a Safe seeds the drops (see [Seeding from a Safe](#seeding-from-a-safe)); until then,
the owner's account seeds them, and the rest is the same:

```mermaid
flowchart TD
  subgraph auto["Automatic, on GitHub, the 1st of the month"]
    A["Generate the two snapshots<br/>and publish them on IPFS"] --> B["Download them back<br/>and verify them"] --> C["Slack message:<br/>amounts, what to do, what to sign"]
  end
  subgraph people["By people"]
    D["A signer runs one command on their own machine<br/>and posts the hashes it prints"] --> E["A signer drags one file per chain<br/>into the Safe"] --> F["Every signer compares the hashes<br/>in the Safe and on their device, and signs"] --> G["Anyone executes:<br/>the drops are seeded"]
  end
  C --> D
```

## Usage

One-time setup — install at the repo root (this is a yarn workspace), configure inside
`snapshots/`:

```sh
nvm install            # at the repo root: the Node.js version in .nvmrc, the one CI tests with
yarn install           # at the repo root
cd snapshots
cp .env.example .env   # then fill in the Alchemy RPC URLs and the Filebase token
```

All three `ALCHEMY_*` RPC URLs are needed: Mainnet and Gnosis for the snapshots themselves, and
Arbitrum for the KIP-86 supply exclusions. They have to serve archive data, since the run reads
chain state as of the last block of the period rather than as of now (see
[The reward formula](#the-reward-formula)) — Alchemy does on every plan, so its URLs work as they
are. `FILEBASE_TOKEN` is used to pin the snapshots to IPFS at the end of the run. The `SUBGRAPH_*`
URLs are used to query juror stakes: the Mainnet one comes pre-filled in `.env.example`, while the
Gnosis subgraph is only served through The Graph's gateway, so its URL needs your own
[API key](https://thegraph.com/studio/apikeys/) filled in.

The monthly run is then, from inside this `snapshots/` directory:

```sh
nvm use          # the Node.js version in .nvmrc
yarn test:live   # about 20 seconds, see below
node cli.js
```

That is the whole thing — no arguments needed. The period defaults to the calendar month before
the run (running any time during August, in UTC, generates the July drop), the amount to compound
on is read back from the previous period's published snapshots, and the reward formula does the
rest. The output ends with the IPFS URLs and the seeding steps covered in
[After the run](#after-the-run). Along the way the run checks itself, and stops rather than publish
a drop that can't be right — see [Safety checks](#safety-checks). `yarn test:live` comes first
because the run can't check two things itself: that no KIP-86 source has gone missing from the
configuration, and that the RPCs still support the `eth_call` state overrides its checks rely on.

The only flags are the escape hatches explained in the sections below:

```
Usage: cli.js [--period={YYYY-MM}] [--lastamount={n}] [--force]

Options:
  --help        Show help                                              [boolean]
  --version     Show version number                                    [boolean]
  --period      The period to generate, as YYYY-MM. Defaults to the calendar
                month before the run, resolved when it starts. Pass it to
                regenerate an older period. The monthly workflow passes the
                one it runs for.                                        [string]
  --lastamount  The amount of tokens, in wei, that were distributed in the
                last period. Defaults to the sum read back from all of the
                last period's published snapshots.                      [string]
  --force       Regenerate the period even if its snapshots are already
                published. Chain state is read at the period's last
                block, so the amounts should come out the same.
                                                      [boolean] [default: false]
```

`--period` pins the period instead of taking it from the calendar when the run starts: to
regenerate an older one, or to run the one the [workflow](#automation) resolved when its run
started, so that the period can't change under a run that crosses midnight. It refuses a period
that has not finished yet, or one before the September 2025 anchor the reward schedule counts from.

## The reward formula

The total reward for a period compounds on the previous period's drop:

```
reward = lastDrop × (1 + target − staked)
```

where `staked` is the share of the adjusted supply staked in Court, averaged over the period and
summed across chains, and `target` is the staking level the drop incentivizes: 33% for September
2025, increasing by 0.2% each period, capped at 50%. Staking below the target makes the reward
grow; staking above it makes it shrink.

The adjusted supply is the PNK total supply minus the Kleros Cooperative's holdings — its wallets
and LP positions across Mainnet, Gnosis and Arbitrum, plus the unvested part of its Sablier streams
and LlamaPay vesting escrows on Mainnet and Arbitrum, which it can still claw back — per
[KIP-86](https://forum.kleros.io/t/kip-86-exclude-pnk-held-by-the-kleros-cooperative-from-kip-66/1423).
The run prints the excluded total with a reminder to cross-check it against the Cooperative's
[DeBank bundle](https://debank.com/bundles/69929/portfolio). DeBank does not show the LlamaPay
escrows (as of October 2026), so they are not part of the bundle's total.

Both the total supply and the Cooperative's holdings are read **at the last block of the period**,
one block per chain — the same UTC instant is a different height on Mainnet, Gnosis and Arbitrum, so
each is resolved separately and printed. This is what makes a period reproducible: read live, the
exclusions drift with the clock, because Sablier streams and vesting escrows keep vesting and LP
positions keep moving.
For July 2026 the drift over the first twelve days of August was 6.28M PNK, 0.82% of the adjusted
supply — enough to change the reward. It also means the DeBank cross-check is only approximate,
since DeBank shows the holdings of today rather than those of the period's last block.

The reward is then split 90% to Mainnet and 10% to Gnosis, and within each chain every juror
claims pro rata to their average stake over the month.

## Last period's drop

The reward formula compounds on the total amount dropped in the previous period, which no longer has
to be passed in by hand: the CLI looks up the previous period in
[`https://court.kleros.io/snapshots.json`](https://court.kleros.io/snapshots.json) and adds up the
`droppedAmount` (in wei) of every chain's snapshot for that period — both the chains it distributes
to today and any other chain the index shows published that period, so a chain that has since left
cannot go missing from the total. That sum is exactly what the jurors were able to claim, so no
assumption is made about how the drop was split between chains.

This means the previous period must already be listed in
[kleros/court](https://github.com/kleros/court/blob/master/src/assets/snapshots.json) **for every
chain** — a missing one would understate the total, so the run aborts with an explicit error
instead. To bypass the lookup (e.g. the PR is not merged yet), pass the total explicitly:

```sh
node cli.js --lastamount=4548884914717575249957358
```

The same snapshots are what the formula's stake is checked against (see [Safety checks](#safety-checks)),
so with `--lastamount` the run doesn't check the stake, and says so.

## Re-run protection

A run only decides _when_ it happens — unless `--period` pins it, the period it generates is derived
from the calendar, so accidentally running twice in the same month regenerates a period that has
already been published and seeded on-chain. Every chain read is pinned to the period's last block,
and a run aborts rather than use a subgraph that hasn't indexed past the period, so the files come
out the same, for the same week: once that week holds its root there is nothing left to sign, and
`seedAllocations` refuses a week that has a root anyway. Rather than publish the period again, the
run aborts if the index already lists a snapshot of the period it is about to generate, for any
chain. To bypass the check (e.g. redoing a bad run on purpose):

```sh
node cli.js --force
```

The check can only see snapshots that have reached the index, so it protects against re-running an
already disbursed month — not against back-to-back runs before the kleros/court PR is merged.

## After the run

The run ends with everything needed to make the drop claimable, and the monthly one puts it in Slack:

1. **Seed the drops on-chain**, following in order the execution steps `verify-snapshot.js` prints on
   a second person's machine (see
   [Verifying snapshots before seeding](#verifying-snapshots-before-seeding)): seed the Mainnet
   merkle drop contract, bridge Gnosis's share via the
   [Gnosis bridge](https://bridge.gnosischain.com/), wrap it xPNK → stPNK on
   [court.kleros.io](https://court.kleros.io), and seed the Gnosis merkle drop contract. Each
   seeding is signed as described in [Signing](#signing): the steps give each seeding as a link to
   the page `node sign.js` serves, which has the browser wallet sign it, followed by what the
   owner's Trezor One should show. The owner has to hold the month's PNK (Mainnet) and, once bridged
   and wrapped, stPNK (Gnosis), and its allowances for the merkle drop contracts must already be in
   place. Once the merkle drop contracts are owned by a Safe, its owners seed them instead, with
   one Safe transaction per chain and nothing to bridge each month: see
   [Seeding from a Safe](#seeding-from-a-safe).
2. **Open a PR to [kleros/court](https://github.com/kleros/court)** adding what follows `/ipfs/` in
   the printed IPFS URLs, `<cid>/<file name>`, to `src/assets/snapshots.json` — the source of truth.
   (`public/snapshots.json`, which the frontend serves and this tool reads back, is generated from it by `scripts/emit-snapshots.js`
   and is not in version control, so editing it directly does nothing.) Jurors cannot claim until
   the PR is merged — and neither the automatic `--lastamount` lookup nor the re-run protection
   can see the period until then, so don't leave it for later.

## Automation

The [Monthly Snapshot workflow](../.github/workflows/monthly-snapshot.yml) runs `yarn test:live` and
then `cli.js`, as a local run does, with master's code and the repository's secrets. It starts by
itself at 03:41 UTC on the 1st of each month, for the month that just closed, and it can be
dispatched from master (Actions → Monthly Snapshot → Run workflow): with no period for the month
before the current one, or with a period to generate that one; `lastamount` and `force` are the
escape hatches above. The run's page shows what `cli.js` reported from `[1/4]` on, KIP-86 figures,
reward and IPFS URLs included, and keeps the snapshot files for 90 days. It leaves out the execution
steps, which stay in the log: they are signed from what `verify-snapshot.js` prints on a second
person's machine (see [Signing](#signing)). Seeding and the kleros/court PR above stay manual.

**The verification.** A second job, `verify`, downloads the snapshots from IPFS, checks that they are
byte for byte the generated files, and runs `verify-snapshot.js` on them (see
[Verifying snapshots before seeding](#verifying-snapshots-before-seeding)). It has the two RPC
secrets that takes, and not `FILEBASE_TOKEN`. It fails when a file is wrong or can't be checked. A
Safe that doesn't hold the drop yet is not a wrong snapshot: the job then passes with a warning, and
the message says how much is missing. Once a Safe can pay, the run also keeps the Safe's batch files,
`safe-ethereum-<period>.json` and `safe-gnosis-<period>.json`, for 90 days. They hold no secret and
no signature; downloading them takes a GitHub account, and a browser that shows one as text has to
save it.

This job catches errors and bad uploads. It can't protect against a GitHub environment that was
tampered with, since it runs in it: **at least one signer still runs `verify-snapshot.js` on their own
machine before anyone signs**, and shares the hashes it prints for the others to compare. That shows the hashes are those of the
published files, not that the files are right (see
[Verifying snapshots before seeding](#verifying-snapshots-before-seeding)): the run's own checks and the
DeBank cross-check are what speaks for the files.

The job can be re-run alone within 30 days: on the run's page, hover over `verify`, then the re-run
icon. It checks the same files again, against the chain as it is then, and a new message follows. That
is what to do once a Safe has been funded, or when the hashes are needed for another nonce.

**The Slack message.** A third job posts how the run went to the Slack incoming webhook in the
`SLACK_WEBHOOK_URL` secret, whose channel is chosen where the webhook is created. It gives the
outcome, each chain's amount, the command that checks the files, and the steps left. Once a Safe
seeds the drops, it also gives each chain's batch file, nonce and safeTxHash, or what the Safe is
short of, in which case there is nothing to sign yet. It is built by
[`src/slack-message.js`](src/slack-message.js) from the jobs' outcomes and the report
`verify-snapshot.js` writes, and carries no line of a log, since an RPC error quotes the keyed URL it
failed on. Without the secret, a scheduled run fails in that job, after generating, and a dispatched
one warns on its page that nobody was told.

**With no Slack message by 06:00 UTC on the 1st**, someone opens Actions → Monthly Snapshot. If a
run is there, its page says where it is or what stopped it. If none is, the schedule didn't fire,
and they dispatch the workflow. GitHub doesn't promise a scheduled run: it can delay or drop one
when it is busy, and it disables a public repository's scheduled workflows after 60 days without
repository activity, which this repository has gone. Nothing here prevents that. If the workflow's
page says it is disabled, enable it there, then dispatch it. GitHub emails a failed scheduled run to
one person only (whoever created the workflow, last changed its schedule or last enabled it), which
is why the message goes to Slack.

After a run that failed to generate, run the workflow again once the cause is fixed. Re-running it
from its page only helps if nothing in the repository had to change: a re-run uses the commit the
run had.

A late run loses nothing, since every chain read is pinned to the period's last block. A run
without a period takes it from the clock when it starts, so re-running such a run in a later month
generates a later period: for an older period, dispatch the workflow with it. Periods still go in
order: a run reads the previous period's published snapshots, and stops unless the previous week is
seeded.

Re-running is safe: a second run of the same period produces identical files, identical CIDs and
identical merkle roots, and `MerkleRedeem.seedAllocations` reverts outright on a week that already
has a root. Once the index lists the period, a run refuses it unless dispatched with `force`.

## Safety checks

A seeded drop can't be undone: `MerkleRedeem` can't replace a week's root, and it has no way to give
tokens back, so PNK seeded against a root nobody can claim from stays locked in it. A run therefore
stops, before it uploads anything or prints the seeding transactions, as soon as something it
computed can't be right:

- **Self-test.** Before anything else, the run runs the offline test suite (see [Tests](#tests)) and
  doesn't start if any of it fails, so code or dependency versions that break it never produce a drop.
- **Stake.** The formula's stake is the previous period's, which the run reads from the subgraph again.
  Each chain's stake has to be, to the wei, the `averageTotalStaked` of its published snapshot of that
  period, so a subgraph whose stake history now adds up to another stake stops the run.
- **Pinned blocks.** Each chain's block has to be its last one before the period ends.
- **KIP-86 exclusions.** The helpers stop on what would otherwise be silently miscounted: Uniswap V4
  positions their Transfer events don't account for, V4 positions holding more PNK than the
  PoolManager, a V2 pair that doesn't trade PNK, Sablier streams refunding more PNK than their
  contract holds, a LlamaPay factory whose events miss escrows, an escrow holding less than it
  reports locked.
- **Reward.** The exclusions have to leave a positive supply, the stake has to be a share of it, and
  the target has to be the one the KIP-66 schedule sets for the period.
- **Before publishing**, on each snapshot exactly as it will be uploaded: every claim is its pro-rata
  share of the drop, under its checksummed address, for no KIP-86 address, with a leaf and a proof
  that the contract's own MerkleProof accepts, under a root that commits to exactly those claims;
  and the chains' drops split the reward. Then on-chain: the previous week is seeded and this one
  isn't (or already holds this exact root), no earlier week holds the root (seeded twice, it would
  pay its claims twice), the chain's MerkleRedeem distributes the chain's token, the deployed
  MerkleRedeem accepts every claim, through an `eth_call` that writes the root into the week's
  storage slot, and its owner is the `owner` in `config.js`, an account or a Safe 1.4.1 (see
  [Seeding from a Safe](#seeding-from-a-safe)). For a Safe, the chain also has to hold
  MultiSendCallOnly 1.4.1's code at the address the Safe's seeding is a delegate call to, and any
  module or transaction guard the Safe has is printed with a ⚠.

When a Safe seeds a week that isn't seeded yet, the run also checks, without stopping, that the Safe
holds the drop and that its seeding, the batch that approves the drop and seeds the week, succeeds
when the Safe simulates it (its `simulateAndRevert`, which runs the batch as executing it would and
keeps nothing). It prints what is missing, to fix before `verify-snapshot.js`, which stops until it
is.

The checks are in [`src/invariants.js`](src/invariants.js). What none of them can catch is a new
kind of Cooperative position the run doesn't look for at all (the DeBank cross-check is still the
way to notice one), or a wrong input the checks take from the same place the computation does, such
as the subgraph's stake history for the period being generated (the next run checks it against the
snapshots this run publishes, but by then they have been seeded).

### Verifying snapshots before seeding

The per-file and on-chain checks can be run again on the published snapshots by anyone, on any
machine, without any key. The monthly workflow does it once, and someone other than the person who
seeds, or at least one of a Safe's signers, does it again on their own machine before anything is
signed. The Slack message has the command ready to paste.

The first time, get the code. This takes [git](https://git-scm.com/downloads) and the Node.js version in
[`.nvmrc`](../.nvmrc) ([nodejs.org](https://nodejs.org/en/download)):

```sh
git clone https://github.com/kleros/pnk-merkle-drop
cd pnk-merkle-drop
corepack enable
YARN_ENABLE_SCRIPTS=false yarn install --immutable
```

The check needs no package's install script, so they are turned off.

Then, each month, from `pnk-merkle-drop/` (the message has the month's two URLs):

```sh
git switch master && git pull &&
YARN_ENABLE_SCRIPTS=false yarn install --immutable &&
cd snapshots &&
node verify-snapshot.js \
  https://cdn.kleros.link/ipfs/<cid>/snapshot-2026-09.json \
  https://cdn.kleros.link/ipfs/<cid>/xdai-snapshot-2026-09.json
```

It downloads the files to `.cache/`, trying for several minutes if the gateway doesn't have them yet,
and takes seconds after that. It also takes files instead of URLs. A chain whose RPC URL isn't in
`.env` is read through the public one in [`src/config.js`](src/config.js).

They catch a file that was corrupted, edited carelessly, or built for the wrong period, block, week
or contract, and they bound what a bad file can cost: its claims can't add up to more than the amount
the seeding transaction carries, which the device shows. They don't recompute the drop: they take the
stakes, the adjusted supply and the amount from the files, and don't repeat the run's reward, supply
or KIP-86 checks. So a file that is wrong but consistent with itself passes them, whether a wrong
input made it so or it was forged on the machine that ran `cli.js`: running them on another machine
shows that what is signed belongs to the published files, not that the files are right.

It takes the week a file would be seeded as from [`snapshots.json`](https://court.kleros.io/snapshots.json)
(the position the file has, or will be appended at). Once every check has passed, it prints the
execution steps `cli.js` prints, for the weeks that aren't seeded yet: each seeding's link to the seeding page and the transaction the way the hardware wallet will
show it, or, when a Safe seeds them, each Safe transaction's batch file, which it writes next to the
snapshot file, and the transaction's data and hashes, but only once each chain's Safe can pay for
its week, which it checks as the run does: until then it stops with what is missing, before writing
any batch file or printing any step. Given only one chain's file, it says it couldn't check the
split between the chains, and prints that chain's steps only, so one chain needn't wait for the
other. It refuses two files of the same chain and period.

### Signing

The seeding transactions are what make a drop permanent. Each one is built from the run's output and
checked on the hardware wallet against a block computed independently, on another machine:

1. Someone other than the signer checks out a reviewed commit of `master` on their own machine, runs
   `verify-snapshot.js` on the IPFS URLs, and sends the signer the block it prints for each unseeded
   week, over a different channel from the one the IPFS links came through.
2. The signer follows the execution steps in order, from `snapshots/`. `node sign.js`, given the
   period's snapshot files as the steps name them (those `cli.js` wrote to `.cache/`, or those
   `verify-snapshot.js` was given), serves the seeding page on `127.0.0.1:8765` for their seedings
   only, and each seeding's link opens it in the browser whose wallet (MetaMask, Rabby…) holds the
   owner's hardware wallet account. The wallet asks for the device's PIN and passphrase itself.
   Ethereum is seeded first. Gnosis's share only reaches the owner on Gnosis once it has been bridged
   and wrapped into stPNK, the steps in between, and until then the page refuses its seeding for want
   of stPNK. The page loads nothing from the internet and only accepts a `seedAllocations` call to
   the chain's MerkleRedeem, at the address and from the owner in `config.js`, of the root and amount
   of the chain's snapshot file, which the server hands it: a link from anywhere else, a site or a
   message, can't have it seed anything else. Its Check runs, through the wallet, everything the
   seeding needs: the selected account is the owner, the wallet is on the chain, the owner has no
   transaction pending, the MerkleRedeem has that owner and token, the week isn't seeded and comes
   right after a seeded one, no earlier week has the root (so a period's files can't seed it twice),
   the owner holds and has approved the amount, the transaction succeeds when simulated as the owner,
   and the wallet is still on that account and chain at the end. Send is only offered after a Check
   that no change of the wallet's account or chain interrupted, and stops if one interrupts its own
   checks. It runs the checks again, hands the wallet exactly that transaction with no value and the
   chain's ID, then waits for it to be mined with the week's root, asking again when a read fails;
   once the wallet may have sent it, the page offers nothing more until it is reloaded, and a reload
   while the transaction is pending stops at the pending check.
   `src/signer/seed.js` holds the page's logic and its state, which the suite runs against a fake
   wallet. Signing with `cast send --trezor` was given up: a Trezor One takes its PIN and passphrase
   from the computer, which cast can't give it, and the owner's account is on a Trezor One with a
   passphrase.
3. On the device, the To address and the data are checked against the block from step 1, not against
   the page or the block `cli.js` printed. The block is what the owner's Trezor One shows: "Send
   message to" the address ("message" being how it shows a call of no value), then, from firmware
   1.14.1 on, the 100 bytes of data in 5 pages of 24, the way the block lists them. Those 100 bytes
   are the whole call, `seedAllocations` (`4CD488AB`) and its week, root and amount, so every page has
   to match. An amount in place of "message" is a transfer, not a seeding: a token transfer shows its
   recipient as the address, which can be the MerkleRedeem's, and no data pages, and would lock the
   tokens in the MerkleRedeem for good. Earlier firmware shows only the first page, which doesn't
   reach the week, the root or the amount: reject the transaction, update the firmware, and sign
   again. The sending account and the network, which the device doesn't show, don't need checking:
   the MerkleRedeem only takes a seeding from its owner, and a seeding sent on the other chain only
   costs gas, since neither MerkleRedeem address holds a contract there that accepts it. Another
   device that shows the data in hex is checked against the link's `data=`, the same 100 bytes. Any
   difference means rejecting the transaction.

This catches a web page, browser extension or laptop that changes the transaction between the files
and the device, and a file edited after the run. It can't catch a file that is wrong from the start
but consistent with itself: the second person checks that the files are what gets signed, not that
the drop is right.

### Seeding from a Safe

Once a Safe owns both merkle drop contracts, its owners seed the drops themselves, and the month's PNK
never leaves the Safe for anyone's account. The run and `verify-snapshot.js` read each MerkleRedeem's
`owner()`, and stop unless it is the `owner` in `src/config.js`. When that owner is a Safe (1.4.1, the
version its transaction hashes are computed for), they write the Safe transaction that seeds each
chain next to its snapshot file, once the Safe can pay for it, as a batch file for Safe{Wallet}'s
Transaction Builder, `safe-ethereum-<period>.json` and `safe-gnosis-<period>.json`, and print what it
does. The owners import the one `verify-snapshot.js` writes, on a signer's machine or in the monthly
workflow, which links it in Slack: they are the same file, and either way what is signed is held
against the hashes a signer's own machine printed.

Each is a batch of two calls. The first is the token's `approve`, of exactly the chain's drop, with
the chain's MerkleRedeem as spender; the second is `seedAllocations` of the chain's week, root and
amount on that MerkleRedeem, which takes the drop from the Safe and so uses the approval up. The Safe
has to hold the drop, PNK on Ethereum and stPNK on Gnosis: the steps start with how much. It needs no
approval beforehand and is left with none afterwards, so no approval stands between two months. The
two chains don't wait on each other.

Safe{Wallet} sends a batch as one Safe transaction: a delegate call to its batching contract,
[MultiSendCallOnly 1.4.1](https://github.com/safe-global/safe-smart-account/blob/v1.4.1/contracts/libraries/MultiSendCallOnly.sol),
at `0x9641d764fc13c8B624c04430C7356C1C7C8102e2` on both chains, which makes the two calls as the Safe,
one after the other, and undoes both if either fails. It is how the treasury Safe's own batches were
sent (its nonce 108 on Ethereum, its nonce 10 on Gnosis). A delegate call runs the contract's code
with the Safe's own powers, so the address matters more than in any other transaction: a seeding is
only ever a delegate call to that address, and an owner asked to sign one to any other address
doesn't. The run and `verify-snapshot.js` stop unless that address holds the code its 1.4.1
deployment has.

A seeding can't be executed while the Safe can't pay for it (it reverts, `GS013`, without using up
the nonce), and once signed it holds up the Safe's queue at its nonce: anything the Safe has to send
first, such as its wrap on Gnosis, then has to take that nonce in its place, and the seeding is
signed again after it. So, each month and on each chain:

1. Fund the Safe first if the run says it lacks anything (see [Safety checks](#safety-checks)), and
   execute anything a Safe sends itself, such as a top-up's bridging (by Ethereum's Safe) and wrap (by
   Gnosis's): each takes the next nonce of its chain's Safe. Then re-run the
   workflow's `verify` job, for a Slack message with what to sign.
2. Then at least one signer runs `verify-snapshot.js` on their own machine, which stops until the Safe
   can pay. Once it can, it writes the batch file, and prints the hashes for the Safe's nonce at that
   moment. The signer posts each chain's three hashes for the others to compare, and the safeTxHash has
   to be the one in the workflow's message.
3. Then the owners sign the seeding, as below.

An owner opens the Safe's Transaction Builder from the printed link, drags in the chain's batch file,
then Create batch and Send batch. Safe{Wallet} shows a batch of 2 actions, sent as a delegate call to
"Safe: MultiSendCallOnly 1.4.1". Where it offers to edit the approval's amount ("Allow access to
tokens?"), that owner leaves it as imported, and doesn't choose to pay the transaction's fee from the
Safe: either makes another transaction, whose hashes aren't the printed ones, and a fee paid by the
Safe would also let a seeding that fails use up its nonce. Each owner checks both actions
against another person's `verify-snapshot.js` output, as in [Signing](#signing): the approval's token, spender and amount, and
the seeding's week, root and amount, the two amounts being the same. Each signs only if Safe{Wallet}
shows the safeTxHash it prints and their device the domain hash and message hash. A device that shows
the transaction's fields instead has to show MultiSendCallOnly's address as `to`, no value, the
printed data, operation 1, gas and refund fields of 0, and the nonce. Safe{Wallet} offers the owner
whose signature completes the threshold to execute the transaction at once, which approves it through
the transaction that executes it, whose screen shows none of these hashes: that owner chooses "No,
later" and signs, and once the transaction has its signatures, any owner executes it. The hashes are
for the Safe's next nonce: if Safe{Wallet} gives the transaction a later one, transactions are queued
before it, and `verify-snapshot.js` is run again once they are executed, for that nonce's hashes.

Once the threshold has signed, anyone can execute the seeding whenever the Safe can pay, as the
signatures are public and `execTransaction` doesn't check who calls it, and only a transaction
executed first at its nonce, such as a rejection, cancels it. So the last owner signs only after the
DeBank cross-check (see [The reward formula](#the-reward-formula)) and a signer's own output.

**Handing the drops to a Safe** is a one-time setup, not done yet, best rehearsed on forks of both
chains first. The Safe is prepared first, so that it can seed as soon as it owns the contracts:

1. Check, on each chain, that the Safe's address holds a Safe 1.4.1 with the owners and threshold
   expected, and no modules: its `VERSION()`, `getOwners()`, `getThreshold()` and
   `getModulesPaginated()`, which Safe{Wallet} shows. The same address can be a different Safe, with
   other owners, on the other chain: check it on the chain at hand before bridging to it or handing it
   a contract.
2. Give the Safe on Gnosis stPNK for the coming months, and top it up before it runs short: the run
   warns once it holds less than the month's drop. Gnosis's share was about 306,000 PNK in November
   2026, so a year is about 3.7M. On Ethereum, the Safe approves the
   [OmniBridge](https://etherscan.io/address/0x88ad09518695c6c3712AC10a214bE5109a655671) for exactly
   the amount, as it is an upgradeable proxy that shouldn't be left an allowance, then calls its
   3-argument `relayTokens(0x93ED3FBe21207Ec2E8f2d3c3de6e058Cb73Bc04d, <receiver>, amount)`. The
   receiver is the Safe's address on Gnosis (Gnosis's `owner` in `src/config.js` once step 4 is
   done), which the signers check in the call Safe{Wallet} decodes, and in the data on a device that
   shows it: the xPNK goes to whatever address is there. Once the bridge has delivered it, the Safe
   calls the
   [xPNK](https://gnosisscan.io/address/0x37b60f4E9A31A64cCc0024dce7D0fD07eAA0F7B3)'s `approve` with
   stPNK as spender, for the amount, then stPNK's `deposit(amount)`. The Safe is a KIP-86 address and
   stPNK counts as PNK, so where its PNK sits doesn't change the supply, except while it is being
   bridged: the OmniBridge isn't excluded, so PNK still on its way when a period ends would count in
   that period's supply. Don't bridge near the end of a month.
3. From the current owner, the account on the Trezor One, call each MerkleRedeem's
   `transferOwnership` with that chain's Safe, as checked in step 1. `sign.js` only sends seedings:
   use the browser wallet that holds the account, on the Write contract tab of each MerkleRedeem's
   verified source on Blockscout, for example. The transfer takes effect at once and only the new
   owner can undo it, so a wrong address loses the contract for good. On the device, "Send message
   to" is the MerkleRedeem, and the data is 36 bytes on 2 pages: `F2FDE38B`, 12 zero bytes, then the
   Safe's 20 bytes. Firmware before 1.14.1 shows only the first page, with only the address's first 8
   bytes: update it first.
4. Set each chain's `owner` in `src/config.js` to its Safe.

The Safe needs no approval of its own for the MerkleRedeems: each month's batch approves what it
seeds. Between steps 3 and 4, while the owner on-chain and the one in `config.js` differ, runs stop
before publishing anything, as they do while a Safe owns one MerkleRedeem and an account the other.
Whoever owns a MerkleRedeem can seed a root that pays out everything still unclaimed in it: with a
Safe, that takes its threshold of owners rather than one key, as long as the Safe has no module, since
a module's transactions need none of the owners' signatures. The run and `verify-snapshot.js` print a
⚠ naming any module the Safe has, and any transaction guard, which could refuse a seeding as it is
executed although it succeeds when simulated.

## Tests

```sh
yarn test        # offline, a few seconds: what the run itself runs first
yarn test:live   # reads the chains through the RPC URLs in .env, about 20 seconds
```

- `test/golden.test.js` regenerates the August 2026 drop from the stake events the subgraph served for
  it, served in the same scrambled order, and requires the published snapshots, byte for byte, along
  with the reward that produced them. The inputs are in `test/fixtures/golden-2026-08.json`, recorded
  by `test/fixtures/generate-golden.js`. `test/subgraph-events.test.js` checks that a stake history
  is refused while the subgraph lags behind the period or reports indexing errors.
- `test/stake-averaging.test.js`, `test/reward.test.js` and `test/merkle.test.js` pin the averaging,
  the formula and the merkle tree, the last one against the contract's own leaf and proof rules.
  `test/period.test.js` pins the period a run generates, by default and with `--period`, and the
  weeks and target it derives from it.
- `test/config.test.js` pins `KIP_86_EXCLUDED_ADDRESSES` to the list in the KIP. Changing it takes a
  KIP, and means changing the test too, citing it.
- `test/kip86-helpers.test.js` runs the exclusion helpers against fake contracts that only answer at
  the pinned block, and `test/invariants.test.js` makes the run's checks stop, except five guards no
  test reaches yet: a zero total or per-juror average stake, a malformed proof, an
  `averageTotalStaked` that isn't the sum of the claims' stakes, and a short Multicall3 answer. Two
  more, claims adding up to more than the drop and more than a wei of dust per claim, can't fail
  once the per-claim checks before them pass; they stay as a backstop.
- `test/seeding.test.js` pins the seeding link and every device line to the September 2026
  seeding, and the order of the execution steps to the October 2026 ones. `test/signer.test.js`
  runs the seeding page's logic against a fake wallet: the links it refuses, among them any that
  isn't the seeding of the snapshot files `sign.js` read, the checks that stop it, the one
  transaction it hands the wallet once they pass, and when it offers to check or send again. It also
  checks that the server answers only requests addressed to 127.0.0.1 or localhost, and that
  `sign.js` listens on 127.0.0.1. `test/redact.test.js` checks that errors print without
  the API keys, and `test/self-test.test.js` that none of them reaches the suite.
- `test/safe.test.js` holds a Safe's batch files to the Transaction Builder's own checksum test
  vector, and its packing and hashes to the treasury Safe's transactions 108, a batch, and 109, a
  single call, on Ethereum, as the Safe recorded them. It pins the November 2026 seedings'
  transactions and hashes, which the Safe's own `getTransactionHash` gives on both chains. On forks
  of both chains, with the merkle drop contracts handed to that Safe, the same batches, built for a
  week not yet seeded, seeded their roots through it, moved exactly the drops and left no allowance.
  `test/verify.test.js` runs `verify-snapshot.js` against fake chains: it writes and prints nothing
  to sign until each chain's Safe can pay, and checks no funds for an account or a seeded week. It
  also pins the report the Slack message is made from, and `test/slack-message.test.js` the message
  for each outcome: complete, well-formed, and with nothing to sign unless everything passed.
  `test/workflow.test.js` runs the workflow's own scripts between the two: the URLs taken from what
  `cli.js` prints, and which outcomes of the check fail the job or reach Slack.
- `test/live` reads the September 2026 exclusions at that period's blocks, where they can't change
  any more. It reads them from every source that held PNK at those blocks, so dropping one of those
  from the configuration fails it; a contract that held none can still be dropped unnoticed. It also
  checks the August 2026 claims against the deployed MerkleRedeem contracts, on their own week and
  through the state override on a week that will never be seeded, that the contracts are still
  owned by the `owner` in `config.js`, that the RPCs answer the treasury Safe's simulation of a
  seeding with the outcome the run reads, and that both chains hold MultiSendCallOnly 1.4.1's code at
  its address.

## Implementation Details

**Note:** this section describes how stakes were originally collected, and the `.cache` leveldb it
introduced. The current run (`src/create-snapshot-from-block-limits.js`) needs no event timestamps:
it finds the period's first and last blocks with a handful of binary-searched block lookups, none of
them cached, reads the stake events between them from the stake subgraphs, and weights each stake by
the blocks it lasted. The leveldb is left over from `src/create-snapshot.js`, which nothing imports
any more, so a fresh checkout is not meaningfully slower than a warm one.

The algorithm to generate the average stakes for the period requires the events being associated with a timestamp.

Unfortunately neither `ethers.js` or `web3.js` returns that information when querying for events.

This requires querying the block info for each block which had a `StakeSet` event emitted, which is **A LOT**.
When querying data from the free providers, we are subject to throttling, which would cause a big delay on the execution.

To prevent this issue we introduced a local `.cache` directory which hosts a `leveldb` instance with the metadata for the blocks.

**IMPORTANT:** Notice that this directory is not in version control, so if you are running a fresh script, it might take a while to run.

For more info on the block downloading, please use the `NODE_DEBUG` env var to see some outputs on the screen:

```
NODE_DEBUG=blocks node cli.js
```

## Rationale

The total stake for a juror is a discrete function of the time as represented below:

       A
       |            .                                                               .
       |            .                                                               .
       |            .                              +- Event                         .
     T |            .                              |                                .
     o |            .                              v                                .
     t |            .                              o                                .
     a |            .                                                               .
     l |            .                                                               .
       |   o        .                                                               .
     S |            .                                                               .
     t |            .                                                               .
     a |            .                                                               .
     k |            .        o                                                      .
     e |            .                                                               .
     d |            .                                                               .
       |            .                                                     o         .
       |            .                                                               .
       +------------+---------------------------------------------------------------+--->
                    .                  Time                                         .
               Start Date                                                        End Date

For this specific case, each point represents a `StakeSet` event.

In order to get the average amount of tokens staked between Start Date and End Date,
we need to transform the discrete function above into a step function like this:

       A
       |            .                                                               .
       |            .                                                               .
       |            .                                                               .
     T |            .                                                               .
     o |            .                                                               .
     t |            .                              o----------------------+         .
     a |            .                                                               .
     l |            .                                                               .
       |   o--------.--------+                                                      .
     S |            .                                                               .
     t |            .                                                               .
     a |            .                                                               .
     k |            .        o---------------------+                                .
     e |            .                                                               .
     d |            .                                                               .
       |            .                                                     o---------.-----
       |            .                                                               .
       +------------+---------------------------------------------------------------+--->
                    .                  Time                                         .
               Start Date                                                        End Date

For the beginning of the interval, we must take the value of the last event **before**
and make the function assume its value from Start Date until the next event within the

For the end of the interval, we must take the value of the last event within the inter
and make the function assume its value from that point until End Date.

Then we calculate the average of the values (heights) of the steps weighted by their duration (widths).
It's important however be careful with the widths at the edge of the interval, as the step should be "clamped".

### Special cases:

1. There are no events before Start Date:

   ```
      A
      |            .                                                               .
      |            .                                                               .
      |            .                              +- Event                         .
    T |            .                              |                                .
    o |            .                              v                                .
    t |            .                              o----------------------+         .
    a |            .                                                               .
    l |            .                                                               .
      |            .                                                               .
    S |            .                                                               .
    t |            .                                                               .
    a |            .                                                               .
    k |            .        o---------------------+                                .
    e |            .                                                               .
    d |            .   +- Assume value zero until the first event                  .
      |            .   |                                                 o---------.-----
      |            .   v                                                           .
      +------------+........+------------------------------------------------------+--->
                   .                  Time                                         .
              Start Date                                                        End Date
   ```

2. There are no events within the interval, but there it:

   ```
      A
      |            .                                                               .
      |            .                                                               .
      |            .                                                               .
    T |            .                                                               .
    o |            .                                                               .
    t |            .       +- Assume a constant value for the period               .
    a |            .       |                                                       .
    l |            .       v                                                       .
      |   o--------.---------------------------------------------------------------.---
    S |            .                                                               .
    t |            .                                                               .
    a |            .                                                               .
    k |            .                                                               .
    e |            .                                                               .
    d |            .                                                               .
      |            .                                                               .
      |            .                                                               .
      +------------+---------------------------------------------------------------+--->
                   .                  Time                                         .
              Start Date                                                        End Date
   ```

3. There are no events within the interval, neither before it:

   ```
      A
      |            .                                                               .
      |            .                                                               .
      |            .                                                               .
    T |            .                                                               .
    o |            .                                                               .
    t |            .                Event out ou the interval is not computed -----.---+
    a |            .                                                               .   |
    l |            .                                                               .   v
      |            .                                                               .   o
    S |            .                                                               .
    t |            .                                                               .
    a |            .                                                               .
    k |            .                                                               .
    e |            .                                                               .
    d |            .                                                               .
      |            .                                                               .
      |            .                                                               .
      +------------+---------------------------------------------------------------+--->
                   .                  Time                                         .
              Start Date                                                        End Date
   ```
