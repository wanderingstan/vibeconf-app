// meet-selectors.js — Google Meet DOM coupling, centralized.
//
// Every Meet-specific literal that preload-meet.js keys off of lives here:
// CSS selectors, aria-label / button text, URL patterns, and the structural
// regexes that read Meet's UI. This is the explicit, swappable surface of the
// "Google Meet" video-call provider — the first step toward a CallProvider
// abstraction where Meet is one backend among others (Slack, etc.).
//
// Pure data plus tiny pure string helpers. NO DOM access, NO side effects, NO
// requires — safe to load in the preload (contextIsolation: false) and, later,
// in a Node-side provider module.
//
// Convention: scalar constants for point lookups (so call sites stay a 1:1
// swap), arrays only where the existing code already iterates a list. Strings
// are copied byte-for-byte from the original inline literals — including the
// case-insensitive `i` flag inside attribute selectors — so this extraction is
// behavior-preserving.

const MEET = {
  // -------------------------------------------------------------------------
  // URLs / navigation
  // -------------------------------------------------------------------------
  url: {
    host: 'meet.google.com',
    // A real meeting code path: /abc-defg-hij (three-four-three letters).
    // Meet also serves a meeting at /meet/abc-defg-hij: a signed-out bot joining
    // via join_call was redirected there on 2026-10-21, and the old start-anchored
    // pattern classified it as Meet home and abandoned the join.
    // Group 1 is the code.
    meetingCodePath: /^\/(?:meet\/)?([a-z]{3}-[a-z]{4}-[a-z]{3})(?:[/?#]|$)/i,
    // Google sign-in redirect (logged-out meet.google.com lands here).
    signInPage: /accounts\.google\.com|ServiceLogin|signin/i,
  },

  // -------------------------------------------------------------------------
  // Microphone — Meet's toggle swaps aria-label + data-is-muted together.
  // -------------------------------------------------------------------------
  mic: {
    button: 'button[data-is-muted][aria-label*="microphone" i]',
    anyButton: 'button[data-is-muted]',
    mutedAttr: 'data-is-muted',
    labelOn: 'Turn off microphone', // label shown when the mic is ON
    labelOff: 'Turn on microphone', // label shown when the mic is OFF
  },

  // -------------------------------------------------------------------------
  // Camera — label is the action you'd take, so it reveals current state.
  // -------------------------------------------------------------------------
  camera: {
    onButton: 'button[aria-label="Turn off camera"]', // present when camera ON
    offButton: 'button[aria-label="Turn on camera"]', // present when camera OFF
  },

  // -------------------------------------------------------------------------
  // Captions (CC). Bilingual labels: Meet localizes to the account locale.
  // -------------------------------------------------------------------------
  captions: {
    region: 'div[role="region"][aria-label="Captions"]',
    enableLabelEn: 'Turn on captions', // click to enable
    enableLabelEs: 'Activar subtítulos',
    disableLabelEn: 'Turn off captions', // present (clickable) only when CC is ON
    disableLabelEs: 'Desactivar subtítulos',
    // Direct querySelector form of the "captions are on" check.
    onSelector: '[aria-label="Turn off captions" i]',
    // 2026-10-22: Meet replaced the toggle with a "Captions and translation"
    // toolbar button that opens a pop-up; the on/off toggle ("Turn on captions"
    // / "Turn off live captions") lives inside it. The toolbar button carries
    // aria-pressed="true" while captions are on, which is the state signal now.
    // Found by its icon name rather than its (localized) label; the English
    // label is the fallback.
    toolbarIcons: ['translate_cc', 'closed_caption', 'closed_caption_off'],
    toolbarLabelEn: 'Captions and translation',
    // Caption "speaker" label Meet uses for the bot's own TTS — filtered out
    // (we record our own speech authoritatively elsewhere). Distinct from the
    // people-tile "(You)" marker.
    selfSpeaker: 'You',
  },

  // -------------------------------------------------------------------------
  // Chat — read & send. Sender headers / message bodies detected structurally.
  // -------------------------------------------------------------------------
  chat: {
    toggle: 'button[aria-label^="Chat with everyone" i], [role="button"][aria-label^="Chat with everyone" i]',
    // Controls that exist only once admitted. The waiting room now has a "Chat
    // with everyone" button of its own (seen 2026-12-15), so the chat toggle
    // alone no longer proves admission; with one of these beside it, it does.
    inCallOnly: '[aria-label^="Raise hand" i], [aria-label^="Lower hand" i], [aria-label^="Present now" i], [aria-label^="Send a reaction" i], [aria-label^="Reactions" i], [aria-label^="Turn on captions" i], [aria-label^="Turn off captions" i]',
    // The chat input renders DIFFERENTLY depending on the account/chat-history
    // setting, so match BOTH shapes and never rely on the aria-label (Meet sets
    // it to "Send a message" OR "History is on" depending on state):
    //   • history OFF → a real <textarea> (match by the stable maxlength=4000)
    //   • history ON  → a contenteditable div role="textbox" aria-multiline
    // The Ask-Gemini box is role="combobox" (not textbox), so it's excluded.
    // Typing/clearing must handle the contenteditable case (see typeIntoInput /
    // inputText) since a contenteditable div has no .value.
    input: 'textarea[maxlength="4000"], [contenteditable="true"][role="textbox"][aria-multiline="true"]',
    sendLabelA: 'Send a message',
    sendLabelB: 'Send message',
    unreadRe: /new message/i,
    messageBody: '[data-message-id]',
    messageIdAttr: 'data-message-id',
    pinMessageRe: /pin message/i,
    // A sender-header timestamp like "2:32 PM".
    timestampRe: /^\d{1,2}:\d{2}\s*([AP]\.?M\.?)?$/i,
    // Pin-affordance chrome that leaks into a message body's innerText (#397).
    // "keep" is the Material Symbols LIGATURE for the pin glyph, so it fuses
    // onto the body with no separator ("…issues/389keepPin message"). Strip
    // only a TRAILING run of chrome tokens, and accept a bare "keep" in that
    // run only when fused (no whitespace before it) or following another
    // chrome token — a sentence genuinely ending in " keep" survives. On the
    // bot's own messages it arrives on its own line instead ("…\nkeep").
    pinHoverText: 'Hover over a message to pin it',
    pinChromeTailRe: /(?:\s*(?:Pin message|Unpin message|Hover over a message to pin it)|(?<=\S)keep|\n\s*keep)(?:keep|Pin message|Unpin message|Hover over a message to pin it|\s)*$/,
    // A body that is NOTHING but chrome tokens (the hover hint's row renders
    // as its own data-message-id div): drop it outright — here "keep" needs
    // no fusion guard because there is no user text for it to belong to.
    pinChromeOnlyRe: /^(?:\s|keep|Pin message|Unpin message|Hover over a message to pin it)*$/,
  },

  // -------------------------------------------------------------------------
  // People pane — the source the speaker tracker reads.
  // -------------------------------------------------------------------------
  people: {
    tile: 'div[role="listitem"][aria-label]',
    // The People pane has multiple sections: "Contributors"/in-call, plus
    // "Also invited" (invited, not joined) and "Waiting to be admitted" (lobby).
    // Only the in-call section's tiles are real participants. Meet wraps them in
    // a region labelled "In call" — scope participant scanning to it so invited /
    // knocking people aren't counted as present (#276).
    inCallRegion: '[role="region"][aria-label="In call" i]',
    // A tile's IDENTITY. aria-label is the display name, which is not unique:
    // Meet gives a screen share its own listitem carrying the SAME aria-label as
    // the person sharing, and two people can simply share a name. Keying on the
    // name meant the second tile silently replaced the first — measured live on
    // 2026-08-04, the presentation tile displaced the person's, and since a
    // presentation tile never pulses, that participant became permanently
    // "not speaking" for the whole call.
    idAttr: 'data-participant-id',
    // Marks a tile as a SCREEN SHARE rather than a person. Meet appends the
    // literal word as a text node inside the status row, after any badges:
    //   <div class="d93U2d qrLqp">…Visitor badge…Presentation</div>
    // Matched on the status row's text rather than the class, since the class is
    // a minified token that changes between Meet builds while the word does not.
    // Localised in a non-English Meet UI, so treated as a HINT: the structural
    // signal (a duplicate identity that never pulses) still stands alone.
    //
    // ⚠️ PEOPLE PANE ONLY. This is a listitem selector, and it does NOT identify
    // a share in the VIDEO GRID — grid tiles have no such status row, so probing
    // one with it silently reports every share as a camera. Measured live on
    // 2026-09-03 (#673): with a real remote share up, the grid's share tile
    // carried ONLY `data-participant-id`, with no role/aria wrapper and no
    // `.d93U2d` anywhere in its ancestry, and a probe using this selector
    // classified a 1606x830 screen share as a webcam.
    //
    // No positive grid-side selector is recorded here because none has been
    // established yet — deliberately, rather than guessing one that would fail
    // the same silent way. Anything needing to tell a share from a camera IN THE
    // GRID must either find one first, or use a signal that does not depend on
    // the pane: the People pane's own presentation listitem gives the sharer's
    // `data-participant-id`, and the grid tile with that id is the share.
    presentationRow: '.d93U2d',
    // Substring, lowercased, because Meet words it differently for the bot's own
    // share than for everyone else's — measured live with three shares up at
    // once: "Your presentation" for self, "Presentation" for the others.
    presentationText: 'presentation',
    // Real participants carry Meet's per-device id. Pseudo-tiles do not: a
    // "Merged audio" listitem (data-cohort-id, no participant id) was being
    // reported as a person in the room, alongside the humans. Structural, so it
    // holds in any UI language.
    requireIdForPerson: true,
    labelledButton: '[role="button"][aria-labelledby]',
    buttonFallback: 'button[aria-label^="People" i], [role="button"][aria-label^="People" i]',
    labelPrefix: 'People',
    selfMarker: '(You)', // text node next to the bot's own display name
  },

  // -------------------------------------------------------------------------
  // The bot's OWN tile in the video grid, and the menu on it. #737.
  //
  // Meet renders the local participant as a floating self view that hangs off
  // the side of the grid rather than sitting in it, which makes the recorded
  // tile region an irregular shape that no window size can correct. "Show in a
  // tile" promotes it to an ordinary grid tile, which is what makes the
  // geometry in bot-view-layout.js hold (#735).
  //
  // All recon done live in the bot's own page on 2026-09-10.
  selfView: {
    // The menu handle, ON the tile. Meet interpolates the bot's display name
    // ("More options for jimmy bot"), so match the PREFIX. Text/ARIA rather
    // than the minified VYBDae-* classes, per this file's house style. The same
    // tile also carries "Reframe" and "Backgrounds and effects".
    moreOptions: 'button[aria-label^="More options for"]',
    // ⚠️ A TOGGLE, not an opener. Clicking it while the menu is already up
    // CLOSES the menu — a probe that clicked unconditionally reported "menu
    // item not found" for exactly this reason. Always branch on aria-expanded.
    expandedAttr: 'aria-expanded',
    // The item to click, matched on its visible text. Its siblings are
    // "Minimize", "Pin to screen" and "Show my full video to others".
    showInTileText: 'show in a tile',
    // Menu items put their label in this span; textContent is the fallback.
    menuItem: '[role^="menuitem"]',
    menuItemLabel: '[jsname="K4r5Ff"]',
    // ⚠️ THREE [role="menu"] nodes are in the DOM at ALL TIMES before anything
    // is clicked — the caption size picker (Default/Tiny/.../Jumbo), the
    // caption colour picker (Default/White/Black/...) and a global menu (Ask
    // Gemini, Change meeting language). A page-wide query for menu items
    // returns those, which reads as "the tile menu opened" when nothing was
    // clicked at all. Scope to the menu that appeared.
    menu: '[role="menu"]',
  },

  // -------------------------------------------------------------------------
  // Present / screen share. Toolbar button cycles through label states; both
  // aria-label and data-tooltip carry the text depending on Meet's build.
  // -------------------------------------------------------------------------
  present: {
    idleRe: /^(?:Share screen|Present now)$/i,
    someoneElseRe: /(.+?)\s+is presenting$/i,
    selfRe: /^You are presenting$/i,
    // "Already presenting" / stop-share affordances (any of these = sharing).
    // Individual variants preserve the original `||` priority order where a
    // specific element is returned and clicked; the combined form is for the
    // boolean "is anything stop-able present" check (a single querySelector,
    // matching the original combined selector used in clickPresentNow's wait).
    stopAriaPresenting: '[aria-label*="Stop presenting" i]',
    stopAriaSharing: '[aria-label*="Stop sharing" i]',
    stopTooltipPresenting: '[data-tooltip*="Stop presenting" i]',
    stopTooltipSharing: '[data-tooltip*="Stop sharing" i]',
    stopSelector:
      '[aria-label*="Stop presenting" i], [aria-label*="Stop sharing" i], [data-tooltip*="Stop presenting" i], [data-tooltip*="Stop sharing" i]',
    // Share-picker options (text). Window-share falls back to full-screen.
    pickerEntireScreenA: 'Your entire screen',
    pickerEntireScreenB: 'Entire screen',
    pickerWindow: 'A window',
    // Intermittent share-failure modal.
    errorTexts: ["Can't share your screen", 'Something went wrong when screen sharing'],
    // Its dismiss affordances: aria-labelled close, else an "Ok"/"OK" button.
    errorDismissSelector: '[aria-label="Close" i], [aria-label="Dismiss" i], [aria-label="Got it" i]',
    okTextA: 'Ok',
    okTextB: 'OK',
  },

  // -------------------------------------------------------------------------
  // Studio sound (voice filter): ⋮ → Settings → Audio → toggle → Close.
  // -------------------------------------------------------------------------
  studioSound: {
    // EXACT match — substring would also hit per-participant "More options for <name>".
    moreOptions: 'button[aria-label="More options" i], [role="button"][aria-label="More options" i]',
    moreOptionsLabelEn: 'More options',
    moreOptionsLabelEs: 'Más opciones',
    toggle: '[role="switch"][aria-label*="Studio sound" i], [aria-label*="Studio sound" i]',
    audioTab: '[role="tab"][aria-label*="Audio" i]',
    audioTabText: 'audio', // left-nav item whose text is exactly "Audio"
    settingsText: 'settings', // menu item whose text starts with "Settings"
    closeDialogLabel: 'Close dialog',
    closeDialogSelector: '[role="dialog"] [aria-label*="Close" i]',
    // #416: the Settings dialog itself + its Material close action. The bot's
    // Meet view never WANTS a Settings dialog open (only setStudioSound opens
    // it, transiently), so a lingering one is always a stuck flow — the modal
    // sweeper closes it as a safety net. DOM captured live in the 2026-07-08
    // stuck-dialog incident.
    // Meet titles this dialog differently depending on which pane it lands on:
    // "Settings" on the main pane, but "Video settings" / "Audio settings" when it
    // opens straight to a sub-pane (seen live in Seth's 2026-07-09 log). An exact
    // aria-label match missed those, so the safety-net close below could not even
    // see the dialog it was meant to rescue. The leading-space in the suffix match
    // keeps it from matching a hypothetical "Foosettings".
    settingsDialog: '[role="dialog"][aria-label="Settings" i], [role="dialog"][aria-label$=" settings" i]',
    settingsCloseAction: '[data-mdc-dialog-action="close"]',
  },

  // -------------------------------------------------------------------------
  // Caption language: ⋮ → Settings → Captions → "Meeting language".
  // -------------------------------------------------------------------------
  // The bot HEARS through Meet's captions, so this is not a display preference:
  // set to the wrong language, Meet emits nonsense from correct speech and the
  // agent answers the nonsense. Meet has no host-level push for this — every
  // participant sets it themselves — so the bot must set its own.
  //
  // Everything here is keyed on ROLES and ACCESSIBLE NAMES, never on Meet's
  // generated classes (`aqdrmf-rymPhb-ibnC6b`…) or jsnames, which rotate on
  // every React rebuild. DOM captured live 2026-07-29.
  captionLanguage: {
    // Left-nav item in the Settings dialog whose own text is exactly "Captions".
    captionsTabText: 'captions',
    // The dropdown's accessible name. Meet renders it as a <div role="combobox"
    // aria-haspopup="listbox"> whose aria-labelledby points at a span holding
    // this text — so we find the combobox by its NAME, not its shape. Meet
    // renamed it from "Language of the meeting" around 2026-10-20 (seen live
    // 2026-11-06); the nightly failed on some runs from then, all by 10-31.
    // The old name stays matched in case an account still has it.
    comboboxLabel: 'meeting language',
    comboboxLabelOld: 'language of the meeting',
    combobox: '[role="combobox"][aria-haspopup="listbox"]',
    // The popup it controls, and its options. Each option carries the BCP-47 tag
    // in data-value ("es-ES", "en-GB", "cmn-Hans-CN"), which is the one durable,
    // semantic hook in this subtree — worth far more than any class name.
    listbox: '[role="listbox"]',
    option: '[role="option"]',
    // Where the currently-selected language is displayed on the closed combobox.
    // Read for verification; matched by position within the combobox rather than
    // by its class, which rotates.
    selectedOption: '[role="option"][aria-selected="true"]',
  },

  // -------------------------------------------------------------------------
  // Join / admission flow.
  // -------------------------------------------------------------------------
  join: {
    // Pre-join "Your name" guest input — three forms, tried in order.
    nameInputs: [
      'input[placeholder="Your name"]',
      'input[aria-label="Your name"]',
      'input[autocomplete="name"]',
    ],
    // CC-diagnostics' looser "is there a name input" probe.
    nameInputLoose: 'input[aria-label*="name" i], input[placeholder*="name" i]',
    joinTextAsk: 'Ask to join',
    joinTextNow: 'Join now',
    // When the meeting's scheduled start is in the future, Meet warns "This
    // meeting hasn't started" and the join button reads "Join anyway" instead
    // of "Join now". Same action — let the bot through.
    joinTextAnyway: 'Join anyway',
    joinTextSwitch: 'Switch here', // direct-join when the account has a lingering presence
    joinLabel: 'Join',
    // The aria-label match for joinLabel is a SUBSTRING match, so it also hits
    // controls that merely CONTAIN "join". These decoys must never be clicked
    // as the join button — "Other ways to join" is an expander that opens a
    // submenu, and clicking it left the bot stuck on the pre-join screen when
    // its own account had a lingering presence (the "Switch here" case).
    joinAriaDecoyRe: /other ways to join|join by phone|join and use|joining info/i,
    // Dialogs to dismiss before the join button on the pre-join screen.
    dismissTexts: ['Got it', 'Dismiss', 'OK', 'Allow', 'Close', 'No thanks', 'Not now'],
    gotItText: 'Got it',
    leaveCallLabel: 'Leave call', // in-call ground truth
    leaveCallTooltip: '[data-tooltip="Leave call"]',
    // AI-recording disclosure dialog (premium calls) — heading match.
    recordingConsentTexts: ['being recorded', 'recorded and transcribed', 'taking notes'],
    // Denial / removal pages.
    denialCantJoin: "You can't join this video call",
    denialRemoved: 'You have been removed from the meeting',
    // "Waiting to be admitted" body text.
    // #330/#376: matched case-INSENSITIVELY (see google-meet-provider.js), so
    // keep these lowercase. Cover Google Meet's lobby-banner variants: "Asking to
    // be let in", "Please wait until the host lets you in", "You'll join the call
    // when someone lets you in", etc.
    waitingTexts: [
      'wait until',
      'asking to be let in',
      'please wait',
      "you'll join the call when",
      'someone lets you in',
      'lets you in',
      'let you in',
    ],
    // #554: the lobby text once nobody is left who can admit us (the host and
    // everyone else left). Lowercase, matched case-insensitively. Meet keeps
    // the knock open another ~10 minutes after this appears.
    noHostTexts: [
      'no one can join a meeting unless invited or admitted by the host',
    ],
  },

  // -------------------------------------------------------------------------
  // Modals / dialogs.
  // -------------------------------------------------------------------------
  modals: {
    gotItText: 'got it', // catch-all dismiss for Meet info modals (lowercased compare)
    // Headings we recognize — for clearer logging only, NOT a gate.
    knownHeadings: [
      'others may see your video differently',
      'your screen may not appear',
      'may not appear to others',
    ],
    anyDialog: '[role="dialog"][aria-modal="true"], [aria-modal="true"], [role="dialog"]',
    dialogOrModal: '[role="dialog"][aria-modal="true"], [role="dialog"]',
    // The recording dialog's "Join now" affordance (Material dialog ok action).
    recordingOkButton: 'button[data-mdc-dialog-action="ok"]',
    // "Ready to present? / This will end your existing presentation" — Meet
    // raises this when a share is triggered while a presentation is already
    // active (a redundant start_share that slipped past the alreadyPresenting
    // guard). We match on the distinctive body phrase (so it only ever fires on
    // the TAKEOVER variant, never a legit first-share confirmation) and click
    // Cancel to KEEP the current presentation rather than tear down the board.
    presentTakeoverMarker: 'existing presentation',
    presentTakeoverCancelText: 'cancel',
    // #404: Meet's free-tier time-limit warning — a toast-style dialog
    // (role=dialog, data-is-auto-hide) with aria-label/heading "Your call ends
    // in N minutes" and body "Free group calls have a limit of 1 hour". DOM
    // captured live in the 2026-07-07 Kate call. Matched generically on the
    // minutes phrase so the later/final warnings (5 min, 1 min) hit too.
    callEndsRe: /call ends in (\d+) minute/i,
    dismissText: 'dismiss', // its only button (lowercased compare)
    // #141: "Your screen is still visible to others. Click to resume presenting
    // or stop screen sharing." Its only control is Close, which the sweeper did
    // not recognise — so it sat over the call UI for 13 minutes on the
    // 2026-07-29 call, covering the captions.
    //
    // Matched on the distinctive BODY phrase, never on a jsname. Google's
    // jsname attributes are minified build output and rotate without notice;
    // this file already carries the scar from indexing on generated structure
    // (see findSpeakingIndicator's history — it matched "3 empty divs" and went
    // deaf when Meet re-rendered). aria-label and visible text are the contract.
    stillVisibleRe: /still visible to others/i,
    // Labels that mean "this dialog has nothing to decide, just make it go away".
    // Used two ways: to close the #141 toast, and by the general rule below.
    closeTexts: ['close', 'close dialog', 'dismiss', 'ok', 'got it'],
    // Pre-join, signed-out bots (2026-12): "To join this meeting, sign in to the
    // email account where you received the invite or continue as a guest", with
    // "Continue as guest" / "Sign in with Google". A signed-out bot has only one
    // way forward, so the sweeper takes it. Matched on aria-label / text, never
    // on Google's rotating class names. Without this, guest joins stall on the
    // pre-join page until "join button not found" (60 s).
    // Since 2026-12-17 the same button can also sit inline on the pre-join panel
    // with no dialog at all ("Continue as guest", then "Or sign in to join").
    continueAsGuestText: 'continue as guest',
    // #61: Meet's idle-timeout prompt — "Are you still there?" with buttons
    // "Leave now" / "Stay in the call". Meet raises it when it sees no input
    // for a couple of minutes and EJECTS the participant if nothing answers.
    // The bot is always still there (its agent is long-polling in
    // wait_for_speech), so we always click Stay.
    stillThereRe: /are you still there/i,
    stayInCallText: 'stay in the call', // lowercased compare; prefix-matched
    // Meet's Gemini notice: "Gemini is available to answer questions about
    // meeting discussions. It won't create a recording or store caption data
    // after the meeting ends. The meeting host can turn it off in settings."
    // with Learn more / Don't show again.
    //
    // Matched on "gemini is available" rather than the full sentence: the rest
    // of that copy is the kind of thing Google rewords, and this pairing of
    // marker + button is specific enough on its own.
    geminiNoticeRe: /gemini is available/i,
    // "Don't show again", not merely closing it — otherwise it returns every
    // call and the bot burns a sweep on it each time. Compared after
    // normalising the apostrophe: Meet renders U+2019, not ASCII.
    dontShowAgainText: "don't show again",
  },
};

// Tiny pure helper: the aria-label selector findByAriaLabel() builds. Kept here
// so the selector shape (button + role=button, substring, case-insensitive)
// stays with the rest of the Meet coupling. Mirrors the original inline literal.
MEET.ariaLabelSelector = (label) =>
  `button[aria-label*="${label}" i], [role="button"][aria-label*="${label}" i]`;

// #346: what kind of page did the bot's view actually land on? Pure, so the
// join-automation gate can be unit-tested without a browser — which is exactly
// the coverage that was missing when this went wrong.
//
// Returns one of:
//   'meeting'  — a real meeting-code URL; run join automation
//   'sign-in'  — Google is demanding sign-in or re-confirmation of identity.
//                A human has to type the password; nothing can automate past it
//   'meet-home'— meet.google.com but not a meeting (/, /new, /landing, …).
//                Benign when idle; a failure if a join was in flight
//   'not-meet' — anywhere else (the vibeconferencing.com/bot-view idle page,
//                an error page, a captive portal, …)
//
// ORDER MATTERS. 'sign-in' is tested first and against the FULL href, because
// Google's challenge URL carries the destination in a `continue=` param and
// percent-encoding leaves "meet.google.com" readable inside it:
//
//   https://accounts.google.com/v3/signin/challenge/pwd?continue=https%3A%2F%2Fmeet.google.com%2Fabc-defg-hij
//
// The host check is therefore on `hostname`, never `href.includes(host)` — the
// latter matched that continue param, classified a password prompt as Meet, and
// then reported it as "Meet home/landing", which is how a five-minute outage
// looked like a bot that never tried to join at all.
MEET.classifyLanding = ({ href = '', hostname = '', pathname = '' } = {}) => {
  if (MEET.url.signInPage.test(href)) return 'sign-in';
  if (hostname !== MEET.url.host) return 'not-meet';
  if (!MEET.url.meetingCodePath.test(pathname)) return 'meet-home';
  return 'meeting';
};

// The meeting code (lowercased) from a Meet pathname, or null when the path is
// not a meeting. Handles both /abc-defg-hij and /meet/abc-defg-hij, so the room
// id is the bare code either way, never "meet/abc-defg-hij".
MEET.meetingCodeFromPath = (pathname = '') => {
  const m = String(pathname || '').match(MEET.url.meetingCodePath);
  return m ? m[1].toLowerCase() : null;
};

module.exports = { MEET };
