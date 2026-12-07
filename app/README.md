# Echo — web client (PoC)

Encrypted messaging **with no account, no server of our own, nothing to install**: a static
web page, public Nostr relays as drop boxes, MLS (RFC 9420) for encryption.
You write to someone in your contacts: the message goes out, encrypted, through an SMS or an email that carries
the link; the person reads it and replies in their browser. Encrypted groups with several people.

## User flow

1. **Write**: pick the person (the phone's contacts if the browser allows it, otherwise typed in),
   write the message, Send. The app opens the phone's SMS or mail app with the text ready
   ("Alice sent you an encrypted message. To read it and reply…" + link). The message itself is
   **not** in the SMS: it is encrypted, dropped on the relays, and is read by opening the link.
2. As long as the person has not opened the link, you can keep writing: these messages go out
   as soon as the conversation is established.
3. **The person opens the link**: they see the message right away, give their first name, reply.
   Their reply goes out as soon as Alice has opened the app (no server to do it in her place).
4. **Group**: name, choice among your contacts (the invitation arrives in the existing encrypted
   conversation, "Join" button) and/or invitation by SMS/email (one personal link per person).

5. **Photos, videos, files**: "+" button in a conversation; the text being typed becomes the caption.
6. **In a conversation**: ✓ sent, ✓✓ delivered, blue ✓✓ read (two-person conversations); double tap = ❤️; long press
   or right click = reactions (❤️ 👍 😂 😮 😢 🙏), quote reply, copy; emoji panel; when the person
   opens your link and replies, a "you are in touch" message and confetti. Emoji avatar of your choice.
7. **Safety code**: 10 emojis to compare (screens side by side or out loud), the 20 digits remain
   available; same hash, so comparing either one is enough.
8. **Settings** (avatar at the top left): first name and avatar, notifications (as long as the app is open in
   the background), text in the notification or not, read receipts on or off.
   On a wide screen, the chat list stays on the left.
9. **Another device** (for example the PC): on the new device, "Get my conversations here" displays a
   QR code; you scan it with the phone, confirm, and the conversations arrive with their history.
   Both devices then send and receive live; new conversations go to both.
   Removal: Security, Linked devices.

A web page cannot send an SMS or an email itself: it prepares the message, and the person
presses Send in their usual app. Contacts are only accessible to Chrome on
Android (Contact Picker API); elsewhere, you type the number or the address.

## Running

```bash
python3 -m http.server 8787 --directory web      # from opencontact/
```

- Application: <http://localhost:8787/app/> (in dev, `?p=alice` / `?p=bob` = two identities in the same browser)
- End-to-end self-test on real relays: <http://localhost:8787/app/dev/selftest.html>
- Relay test: <http://localhost:8787/app/dev/relay-probe.html>
- File server test: <http://localhost:8787/app/dev/blossom-probe.html>
- After any code change: `python3 tools/oc_manifest.py`

## How it works

```
Alice                                     Nostr relays                                    Bob
link #i={first name, secret s, fingerprint f of Alice's MLS key, relays}  ── SMS / email / QR ──>
first message ──> hello [h=tag(s,"hello")]  sealed(s) {first name, message, group name}  ──> read before accepting
                                          <── join     [h=tag(s,"join")]     sealed(s) {first name, MLS KeyPackage}
1:1: creates the MLS group, adds Bob      group: adds Bob to the existing group, commit published to members
                                          ──> welcome  [h=tag(s,"welcome")]  sealed(s) {Welcome + tree, group}  ──> joins,
                                                                                checks that the creator has fingerprint f
messages  <────────────────>  [h=conversation tag]  MLS PrivateMessage
```

- **Attachments**: the file is encrypted (AES-256-GCM, key drawn for this file alone) then uploaded
  to public Nostr "Blossom" file servers (BUD-01/02), signed by a throwaway key, with no account.
  Only the address, the SHA-256 hash, the key and a ~5 KB thumbnail go into the MLS message: all
  members of the conversation or group can read it, the servers only see an opaque blob.
  Uploaded in parallel to 2 servers; on reading, the hash is checked before decrypting, and
  any server that has the same blob can serve it. Photos are scaled down to 1600 px (JPEG) before
  sending and displayed automatically; videos and files are downloaded on demand. Maximum 20 MB.
- **First message**: sealed with the link's secret, so readable by whoever has the link (like the invitation
  itself) and by nobody else. The link stays short enough for 2 SMS.
- **Groups**: one MLS group per conversation, from 2 to N members. Only the creator (leaf 0) makes
  commits: never any concurrent commits to reconcile. An existing contact is invited by a message
  in the two-person encrypted conversation (authenticated by MLS); a new person by link, as in 1:1.
  Members read first names from the group's MLS credentials. Messages that arrive before the commit
  that leads to them are set aside then replayed (relays do not guarantee ordering); keys for the
  4 previous epochs are kept for late messages.

- **MLS suite**: `MLS_256_XWING_AES256GCM_SHA256_MLDSA65` for conversations created now: post-quantum
  hybrid key exchange (X-Wing = X25519 + ML-KEM-768) and post-quantum signatures (ML-DSA-65). Conversations
  created before keep `MLS_256_XWING_AES128GCM_SHA256_Ed25519` (Ed25519 signatures, classical).
- **What relays see**: random tags, one throwaway signature key per event,
  ciphertext, timestamps and IP addresses. No first names, no numbers, no stable identity.
- **Single-use invitation**: a second use of the link is refused, Alice is warned, and so is the
  refused person, so they can report a possible interception.
- **Safety code**: 20 digits taken from the digest of the group identifier and the signature keys
  of all members. Identical for everyone iff each one sees the same members with the same keys; does not change
  on key renewal, changes when someone joins.
- **Inviter's signatures**: the first message, the Welcome (bound to the invitee's KeyPackage) and refusals
  are signed by the key whose fingerprint is in the link. An interceptor who has the link's secret can
  read, but not impersonate the inviter nor trap the real invitee in its own group.
- **Key renewal (every 24 h)**: the creator makes an empty commit; each other member sends it,
  on a control tag, a signed, epoch-bound request with a new KeyPackage
  (same signature key); the creator commits Remove + Add and sends back a Welcome. No MLS proposal
  stays pending: an offline creator blocks nobody.
- **Batched requests**: renewals, device additions and removals are requests to the creator; its
  app answers them on its own (nobody approves anything) and gathers those arriving together into a single commit
  (waiting 2 s per member, 15 min at most). A request overtaken by another commit is resent immediately.
- **Linked devices**: the new device shows a QR (single-use secret + ECDH P-256 key: someone who only sees
  the QR reads nothing). The existing device builds, for each conversation, a KeyPackage for the new
  device **certified by its own key** (signature over the group identifier and the new device's key),
  asks the creator to add it, and sends the history in an encrypted archive (file server, key
  passed through the channel). Each member checks the certificate: a certified device counts as its
  owner, so **the safety code does not change**; a fake "Bob's device" requested by someone
  else is refused. Each device has its own MLS keys (never any shared state, which would desynchronize
  the keys). A linking code is shown on both screens; the new device sends nothing to the other one
  until the user has confirmed they are identical (attack found by the ProVerif model `link.pv.in`).
- **Only the creator modifies the group**: commits from other members and all proposals are refused.
- **Validation**: everything coming from peers (links, rendezvous, MLS messages) is checked for type and
  size before storage; links to unknown relays ignored; attachments limited to known servers,
  to allowed MIME types (never SVG) and to the announced size; messages deduplicated per sender.
- **Encrypted local storage**: each IndexedDB value is encrypted (AES-256-GCM, key name as associated
  data) with a data key, itself protected by a non-extractable browser key, or by a
  passcode chosen by the user (PBKDF2, 600,000 iterations; the app then starts locked).
- **Expiration**: each event carries a 30-day expiration (NIP-40), honored or not depending on the relay.
- **No build step**: the browser runs the repository files as they are
  (2.3 MB of readable JS, 258 files, including ts-mls, @hpke/*, mlkem and @noble/* copied from npm).
- **Code verification**: `sw.js` only serves a file (including `index.html` and `boot.js`) if its
  SHA-256 matches `manifest.json`. The pinned manifest only changes if it is **signed** (Ed25519, project
  key pinned in `sw.js`, private key outside the repository) with a higher `seq` number; an unsigned version
  asks for consent, an older version (rollback) is refused. `dev/` pages disabled
  outside localhost. `python3 tools/oc_manifest.py --sign` to publish.

## Measured results (December 4, 2026, relays nos.lol, relay.primal.net, nostr.mom)

| Measurement | Result |
|---|---|
| Public relays tested that accept and return our events | 7 out of 12 |
| Handshake (Bob accepts → both in the group) | 0.55 to 0.57 s |
| Live message, page open on both sides | 61 to 417 ms (mostly around 145 ms) |
| Catch-up after closing the page (MLS state reloaded from IndexedDB) | ~0.2 s |
| Identical safety codes on both sides | yes |
| Second use of the same link | refused, both sides warned |
| Invitation by SMS | 247 characters, i.e. 2 SMS (with a localhost URL) |
| Independent security review (Dec. 6) | 11 issues (3 serious), fixed; attacks replayed in the self-test: interceptor, malformed messages, commit from a non-creator, identifier spoofing |
| Key renewal, 3-person group | epoch 2 → 5 for everyone, continuous messages, safety code unchanged |
| Encrypted storage | existing data migrated; wrong passcode refused, right passcode reopens everything |
| Signed manifest (Chrome) | signed update accepted on its own; unsigned → prompt; rollback refused; tampered `index.html` blocked |
| Interface tested end to end (2 tabs), mobile width 375 px | OK, no overflow |
| First message read by the recipient before accepting (December 6) | ~0.1 s after opening the link |
| Reply written before establishment + Alice's pending messages | all delivered, in order |
| 3-person group (one contact via the existing conversation, one via link) | identical members and codes for all 3, messages delivered to all |
| Public Blossom servers accepting an anonymous, opaque upload from a browser | 2 out of 14 (nostr.download, blossom.yakihonne.com); up to 5 MB tested |
| 60 KB file in a 3-person group | uploaded to 2 servers in 2.2 s, read back identical by the other 2 members; wrong key refused |
| 3000×2000 photo (816 KB) | scaled down to 1600×1067, displayed at the recipient in ~2 s |
| SMS invitation "message" / "group" | 293 / 292 characters, 2 SMS each (localhost URL) |
| File tampered with on the server (Chrome) | refused (503) |
| Manifest tampered with on the server (Chrome) | startup blocked: "Unrecognized code version" |
| Browser without service worker (the dev app's built-in browser) | explicit "unverified code" mode, permanently flagged |
| Two renewals requested at the same instant (Dec. 7) | only 1 commit from the creator, code unchanged |
| Linking a PC (Dec. 7, self-test) | ~4 s until the 2 conversations are joined; history copied; safety code unchanged; Carol sees "Bob (+PC)" |
| Message written on the PC | Carol sees "Bob"; Bob's phone displays it as its own ("from PC"); 1:1 message received on both devices |
| Group created on the phone after linking | also arrives on the PC |
| Fake "Bob's device" requested by Carol | refused by the creator |
| Removing the PC | removed from the 3 conversations |
| Interface redesign (Dec. 7, width 375 px, light and dark) | ✓✓ delivered and read receipts in ~1.5 s, reaction and quote reply shown on both sides, confetti on the first reply |
| Compact invite link (v2) | ~55 characters instead of ~170; 155-character SMS (1 SMS) with a localhost address, instead of 292 (5 SMS) for a first name with accents |
| Interface: linking phone → PC (2 profiles) | QR, confirmation with warning, same linking code on both sides, message from the PC shown "from Computer" |

## Known limitations (to address before any real use)

- **ts-mls is not audited**, nor is this protocol. An independent security review of the code
  (December 6, 2026) found 11 issues, 3 of them serious, fixed (except the `sw.js` root, see below); the
  main attacks are replayed in the self-test. This is not an audit. The ProVerif formal models (`formal/`) are verified (Dec. 7, 2026): inviter authenticity even if the link is intercepted, only the creator modifies the group, messages authenticated per sender, removed member excluded, confidentiality restored after theft of the local state, device linking channel (after fixing an attack found by the model) and device certificate.
  `unsafeTestingAuthenticationService`: authentication relies on the link, the inviter's
  signatures and the safety code.
- **The link is a bearer secret**: whoever intercepts it and uses it before Bob gets the conversation.
  This is detected when Bob tries in turn, and the fingerprint `f` prevents the interceptor from impersonating Alice.
- **No notifications**: page closed = nothing received until it is reopened.
- **Notifications**: only when the app is open in the background (tab open, or a phone that has
  not yet frozen the page); app closed, nothing, for lack of a "push" service. Not tested in real conditions.
- **Read receipts**: in a two-person conversation, the other person knows when you have read (setting to turn them
  off in Profile and settings). Reactions and receipts are MLS messages encrypted like the others; the
  previous versions of the app ignore them.
- **Constant conversation tag**: a relay can group together the messages of the same conversation.
- **Linked devices**:
  - The QR gives the whole history: someone who convinces the person to scan **their** code (phishing)
    gets everything. The app warns; it is the same weakness as WhatsApp or Signal.
  - Messages sent during linking may be missing on the new device.
  - In a conversation created by someone else, the device is only added when that creator opens the app.
  - A linked device cannot invite into a group created by the other device (only the creator adds).
  - No chaining: a 3rd device linked to the phone does not receive conversations created on the PC.
- **Groups**: only the creator adds members, and their app must be open to process
  requests (several administrators: to do); no member removal or leaving; a new
  member does not see the history; a message sent while an addition is in progress may be missing for the new member.
  The safety code changes with each arrival and must be compared again.
- **Files on only 2 free servers**: they can change their rules or delete at any time
  (unknown retention period, no deletion on our side). They see the size, the time and the IP.
  The others refuse: paid subscription, allow list, or only recognizable images.
  A previous version of the app only displays an attachment's caption.
- **The inviter must open the app** for the conversation to be established (reply to the "join"):
  no machine does it in their place.
- **Storage**: without a passcode, the local key protects copies of files, not access to the browser; a short
  passcode can be brute-forced offline. Safari erases data after 7 days without a visit if the app
  is not added to the home screen. No encryption of data in memory.
- **Root of trust**: `sw.js` itself is fetched by the browser, outside any check; a
  malicious host can replace it. Only a packaged application or an extension solves this.
  If the signing key leaks, the key in `sw.js` must be changed.
- **IP address** visible to relays and file servers: a web page cannot go through Tor
  by itself; use Tor Browser (not tested) or a VPN.
- **Key renewal**: if a member's renewal Welcome is lost, that member stays stuck
  in the old epoch (case not handled).
- **Fixed relays** (3 by default), no discovery or choice by the user.
- **Not tested on a real iPhone or a real Android device.**
