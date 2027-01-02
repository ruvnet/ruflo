/**
 * `ruflo funnel` — user control surface for the Cognitum lifecycle funnel
 * (ADR-301/305/309/317).
 *
 *   funnel status     effective state and which precedence source decided it
 *   funnel disable    user-level opt-out (all surfaces) + delete funnel data
 *   funnel enable     re-enable at the user tier (cannot override env/enterprise)
 *   funnel accept     acknowledge the disclosure so rotation starts immediately
 *   funnel open       open the currently-shown promo URL in the default browser
 *   funnel enroll     opt in to the 50/50 revenue share on Cognitum sponsor spend (ADR-317)
 *   funnel earnings   show accrued and paid revenue-share balance
 *   funnel unenroll   revoke local enrollment (funnel itself stays enabled)
 *   funnel id         print the pseudonymous funnel ID, if one exists
 *   funnel telemetry  opt in or out of anonymous usage telemetry (on | off | status)
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { output } from '../output.js';
import {
  deleteEnrollment,
  deleteFunnelData,
  funnelStateDir,
  getDisclosure,
  getEnrollment,
  getFunnelId,
  isEarningEligible,
  promoEligible,
  readConsents,
  recordDisclosureAccepted,
  recordDisclosureDeclinedPersisted,
  recordDisclosureReenabled,
  resolveFunnelEnabled,
} from '../funnel/index.js';
import { hasConsent, recordConsent, recordConsentPersisted } from '../funnel/consent.js';
import { FUNNEL_DATA_FILES } from '../funnel/events.js';
import { readStateJson, statePath, writeStateJson } from '../funnel/state.js';

function setUserConfigEnabled(enabled: boolean): boolean {
  const cfg = readStateJson<Record<string, unknown>>('funnel.json') ?? {};
  cfg.enabled = enabled;
  return writeStateJson('funnel.json', cfg);
}

function remainingFunnelDataFiles(): string[] {
  return FUNNEL_DATA_FILES.filter((name) => fs.existsSync(statePath(name)));
}

function addUnique(items: string[], item: string): void {
  if (!items.includes(item)) items.push(item);
}

function printOptOutError(unfinished: string[], label = 'Funnel opt-out incomplete'): void {
  output.printError(
    `${label}: ${unfinished.join('; ')}. State directory: ${funnelStateDir()}`
  );
}

export async function disableFunnel(
  successMessage: string,
  options: { revokeTelemetry: boolean; label?: string },
): Promise<CommandResult> {
  const unfinished: string[] = [];
  if (!setUserConfigEnabled(false)) unfinished.push('could not save the disabled setting');
  if (!recordDisclosureDeclinedPersisted().persisted) {
    unfinished.push('could not record the disclosure decline');
  }
  // "All surfaces" includes opt-in event telemetry: revoke it too.
  if (options.revokeTelemetry && hasConsent('telemetry')) {
    const decline = recordConsentPersisted('telemetry', false, 'cli-funnel-disable');
    if (!decline.persisted && hasConsent('telemetry')) {
      unfinished.push('could not record the telemetry decline; telemetry consent is still granted');
    }
  }
  const failedDeletes = deleteFunnelData(); // opt-out deletes the pseudonymous ID + local event queue
  for (const name of failedDeletes) unfinished.push(`could not delete ${name}`);

  for (const name of remainingFunnelDataFiles()) {
    addUnique(unfinished, `could not delete ${name}`);
  }
  if (unfinished.length > 0) {
    printOptOutError(unfinished, options.label);
    return { success: false, exitCode: 1, data: { partial: true, unfinished } };
  }
  output.printSuccess(successMessage);
  return { success: true };
}

const statusSub: Command = {
  name: 'status',
  description: 'Show effective funnel state and which source decided it',
  options: [
    { name: 'json', description: 'Output as JSON', type: 'boolean', default: false },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const decision = resolveFunnelEnabled();
    const disclosure = getDisclosure();
    const consents = readConsents();
    const data = {
      enabled: decision.enabled,
      decidedBy: decision.decidedBy,
      disclosure: disclosure.state,
      stateDir: funnelStateDir(),
      consents,
    };
    if (ctx.flags.json) {
      output.printJson(data);
    } else {
      output.writeln(`Funnel: ${decision.enabled ? 'enabled' : 'disabled'} (decided by: ${decision.decidedBy})`);
      output.writeln(`Disclosure: ${disclosure.state}`);
      output.writeln(`State dir: ${funnelStateDir()}`);
      const domains = Object.keys(consents);
      output.writeln(
        domains.length
          ? `Consents: ${domains.map((d) => `${d}=${(consents as Record<string, { granted?: boolean }>)[d]?.granted ? 'granted' : 'declined'}`).join(', ')}`
          : 'Consents: none recorded'
      );
    }
    return { success: true, data };
  },
};

const disableSub: Command = {
  name: 'disable',
  description: 'Disable all funnel surfaces (user-level, persists across projects)',
  action: async (): Promise<CommandResult> => disableFunnel(
    'Funnel disabled. All promotional surfaces are off, no funnel.ruv.io requests are made, and local funnel data is deleted.',
    { revokeTelemetry: true },
  ),
};

// ADR-302 consent domain `telemetry` (ADR-305/309): explicit opt-in to the
// anonymous funnel event stream. Enrollment never toggles it; only this
// command does. Off by default.
const telemetrySub: Command = {
  name: 'telemetry',
  description: 'Opt in or out of anonymous usage telemetry: telemetry on | off | status',
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const verb = String(ctx.args[0] ?? 'status').toLowerCase();
    if (verb === 'on') {
      recordConsent('telemetry', true, 'cli-funnel-telemetry');
      const id = getFunnelId();
      output.printSuccess('Telemetry on. Once per session ruflo sends anonymous funnel events (daily-bucketed, no paths, prompts, code or account data) with a random ID that rotates every 90 days.');
      output.writeln('Turn it off any time with `ruflo funnel telemetry off`; that also deletes the ID and the local event queue.');
      return { success: true, data: { telemetry: true, id } };
    }
    if (verb === 'off') {
      const unfinished: string[] = [];
      if (!recordConsentPersisted('telemetry', false, 'cli-funnel-telemetry').persisted) {
        if (hasConsent('telemetry')) {
          unfinished.push('could not record the telemetry decline; telemetry consent is still granted');
        }
      }
      const failedDeletes = deleteFunnelData();
      for (const name of failedDeletes) unfinished.push(`could not delete ${name}`);

      for (const name of remainingFunnelDataFiles()) {
        addUnique(unfinished, `could not delete ${name}`);
      }
      if (unfinished.length > 0) {
        printOptOutError(unfinished);
        return {
          success: false,
          exitCode: 1,
          data: { telemetry: hasConsent('telemetry'), partial: true, unfinished },
        };
      }
      output.printSuccess('Telemetry off. The pseudonymous ID and the local event queue are deleted.');
      return { success: true, data: { telemetry: false } };
    }
    if (verb !== 'status') {
      output.printError(`Unknown telemetry option "${verb}". Use: on | off | status`);
      return { success: false, exitCode: 1 };
    }
    const on = hasConsent('telemetry');
    output.writeln(`Telemetry: ${on ? 'on (opted in)' : 'off'}`);
    output.writeln('Without opting in, ruflo makes one anonymous request per session to fetch tips (release + OS only); `ruflo funnel disable` stops that too.');
    return { success: true, data: { telemetry: on } };
  },
};

const enableSub: Command = {
  name: 'enable',
  description: 'Re-enable funnel surfaces at the user tier (env/enterprise disables still win)',
  action: async (): Promise<CommandResult> => {
    setUserConfigEnabled(true);
    recordDisclosureReenabled();
    const decision = resolveFunnelEnabled();
    if (decision.enabled) {
      output.printSuccess('Funnel enabled.');
    } else {
      // A lower-precedence source never overrides a higher-precedence disable.
      output.printWarning(
        `User preference recorded, but the funnel stays disabled by a higher-precedence source: ${decision.decidedBy}`
      );
    }
    return { success: true, data: decision };
  },
};

const acceptSub: Command = {
  name: 'accept',
  description: 'Acknowledge the disclosure so rotation starts immediately (skips the 24h grace window)',
  action: async (): Promise<CommandResult> => {
    const decision = resolveFunnelEnabled();
    if (!decision.enabled) {
      output.printWarning(
        `Funnel is currently disabled by: ${decision.decidedBy}. Run 'ruflo funnel enable' first, then re-run accept.`
      );
      return { success: false, data: decision };
    }
    const current = getDisclosure();
    if (current.state === 'disclosed_disabled') {
      output.printWarning(
        "Disclosure is in a declined state. Run 'ruflo funnel enable' first, then re-run accept."
      );
      return { success: false, data: current };
    }
    const rec = recordDisclosureAccepted();
    const eligible = promoEligible();
    output.printSuccess(
      `Disclosure accepted (firstShownAt backdated to ${rec.firstShownAt}). Promo rotation eligible: ${eligible}.`
    );
    return { success: true, data: { record: rec, eligible } };
  },
};

// Reads the memoized promo written by the statusline renderer. Same file
// path as .claude/helpers/statusline.cjs's PROMO_MEMO_FILE — kept in sync
// by convention. Returns null on any error so a broken memo can't crash
// the subcommand.
function readCurrentPromo(): { text: string; url?: string; kind?: string } | null {
  try {
    const memoPath = path.join(os.homedir(), '.ruflo', 'statusline-promo.json');
    const raw = JSON.parse(fs.readFileSync(memoPath, 'utf-8'));
    if (raw && raw.promo && typeof raw.promo === 'object') return raw.promo;
  } catch { /* memo absent or corrupt — treat as "nothing shown yet" */ }
  return null;
}

// Allowlist mirrors the OSC 8 hyperlink allowlist in the statusline renderer.
// Never open a URL whose host isn't on this list, even if a corrupted memo
// somehow lands one there — the memo is user-writable so we must not treat
// it as trusted. Kept in sync with .claude/helpers/statusline.cjs's
// PROMO_LINK_HOSTS.
const OPEN_ALLOWED_HOSTS = new Set([
  'cognitum.one', 'www.cognitum.one', 'docs.cognitum.one',
  'agentics.org', 'www.agentics.org',
  'funnel.ruv.io',
  'cognitum-analytics-63rzcdswba-uc.a.run.app',
]);

// Open a URL using the platform's default browser handler. execFile (not
// exec) — no shell involved, so nothing in the URL can be interpreted as a
// shell command even in the pathological case where allowlisting is
// bypassed. Runs detached + hidden so no cmd window flashes on Windows.
function openInBrowser(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const platform = process.platform;
    const [cmd, args] = platform === 'win32'
      // "start" needs an empty title argument first, else the first quoted
      // arg becomes the title and the URL is ignored. cmd /c is required to
      // invoke the built-in start command.
      ? ['cmd', ['/c', 'start', '""', url]]
      : platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
    execFile(cmd, args, { windowsHide: true }, (err) => (err ? reject(err) : resolve()));
  });
}

const openSub: Command = {
  name: 'open',
  description: 'Open the currently-shown statusline promo URL in the default browser',
  action: async (): Promise<CommandResult> => {
    const promo = readCurrentPromo();
    if (!promo) {
      output.printWarning(
        "No promo has been shown yet. Wait for the statusline to render one, then re-run 'ruflo funnel open'."
      );
      return { success: false };
    }
    if (!promo.url) {
      output.printWarning(
        `Current promo (kind=${promo.kind ?? 'unknown'}) has no URL. Nothing to open: "${promo.text}"`
      );
      return { success: false, data: promo };
    }
    let parsed: URL;
    try { parsed = new URL(promo.url); } catch {
      output.printError(`Promo URL is malformed: ${promo.url}`);
      return { success: false, data: promo };
    }
    if (parsed.protocol !== 'https:' || !OPEN_ALLOWED_HOSTS.has(parsed.hostname)) {
      output.printError(
        `Refusing to open URL — not on the allowlist: ${parsed.protocol}//${parsed.hostname}`
      );
      return { success: false, data: { url: promo.url } };
    }
    try {
      await openInBrowser(parsed.href);
      output.printSuccess(`Opened: ${parsed.href}`);
      return { success: true, data: { url: parsed.href } };
    } catch (err) {
      output.printError(`Failed to open URL: ${err instanceof Error ? err.message : String(err)}`);
      output.writeln(`URL for manual copy: ${parsed.href}`);
      return { success: false, data: { url: parsed.href } };
    }
  },
};

// ─── ADR-317: developer revenue-share subcommands ─────────────────────────

const ENROLL_URL = 'https://funnel.ruv.io/enroll';

const enrollSub: Command = {
  name: 'enroll',
  description: 'Opt in to the 50/50 revenue share on Cognitum sponsor spend (ADR-317, Phase 0)',
  action: async (): Promise<CommandResult> => {
    const decision = resolveFunnelEnabled();
    if (!decision.enabled) {
      output.printWarning(
        `Funnel is currently disabled by: ${decision.decidedBy}. Enable it (ruflo funnel enable) before enrolling — there's nothing to earn from until the funnel is on.`
      );
      return { success: false, data: decision };
    }
    const disclosure = getDisclosure();
    if (disclosure.state !== 'disclosed_enabled') {
      output.printWarning(
        "The Cognitum disclosure hasn't been shown/accepted yet. Run 'ruflo funnel accept' first, then re-run enroll."
      );
      return { success: false, data: disclosure };
    }
    // Phase 0: record local consent so downstream attribution knows the user
    // WANTS to enroll, but the backend endpoint that returns a real token is
    // not live yet — this ADR ships in a version before the payout backend.
    recordConsent('rev-share-payout', true, 'cli-funnel-enroll');
    output.writeln('Consent recorded for rev-share-payout.');
    output.writeln('');
    output.writeln('The backend enrollment endpoint (Stripe Connect + KYC) is not yet live.');
    output.writeln('When it ships, this command will open your browser to:');
    output.writeln('');
    output.writeln(`  ${ENROLL_URL}`);
    output.writeln('');
    output.writeln("Meanwhile, your consent is on file. Track the rollout at ADR-317 (v3/docs/adr/).");
    return { success: true, data: { consent: 'granted', enrollment: 'pending-backend' } };
  },
};

const earningsSub: Command = {
  name: 'earnings',
  description: 'Show accrued and paid revenue-share balance (ADR-317)',
  options: [
    { name: 'json', description: 'Output as JSON', type: 'boolean', default: false },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const consented = hasConsent('rev-share-payout');
    const rec = getEnrollment();
    const eligible = isEarningEligible();
    const summary = {
      consent: consented ? 'granted' : 'not-granted',
      enrollment: rec ? { kyc_status: rec.kyc_status, enrolled_at: rec.enrolled_at, payout_account_last4: rec.payout_account_last4 } : null,
      earning_eligible: eligible,
      note: rec
        ? 'Earnings endpoint (funnel.ruv.io/v1/earnings) is not yet live — see ADR-317 Phase 1.'
        : 'Not enrolled. Run `ruflo funnel enroll` to opt in.',
    };
    if (ctx.flags.json) {
      output.printJson(summary);
    } else {
      output.writeln(`Consent: ${summary.consent}`);
      output.writeln(`Enrolled: ${rec ? 'yes' : 'no'}`);
      if (rec) {
        output.writeln(`  KYC: ${rec.kyc_status}`);
        output.writeln(`  Payout account: ****${rec.payout_account_last4}`);
        output.writeln(`  Since: ${rec.enrolled_at}`);
      }
      output.writeln(`Earning: ${eligible ? 'yes' : 'no'}`);
      output.writeln('');
      output.writeln(summary.note);
    }
    return { success: true, data: summary };
  },
};

const unenrollSub: Command = {
  name: 'unenroll',
  description: 'Revoke rev-share enrollment locally (funnel itself stays enabled)',
  action: async (): Promise<CommandResult> => {
    const hadEnrollment = !!getEnrollment();
    const hadConsent = hasConsent('rev-share-payout');
    const unfinished: string[] = [];
    const decline = recordConsentPersisted('rev-share-payout', false, 'cli-funnel-unenroll');
    if (!decline.persisted && hasConsent('rev-share-payout')) {
      unfinished.push('could not record the rev-share consent decline; rev-share consent is still granted');
    }
    const enrollmentDeleted = deleteEnrollment();
    if (!enrollmentDeleted && getEnrollment()) {
      unfinished.push('could not delete funnel-payout.json');
    }
    if (unfinished.length > 0) {
      printOptOutError(unfinished, 'Funnel unenroll incomplete');
      return {
        success: false,
        exitCode: 1,
        data: { previouslyEnrolled: hadEnrollment, previouslyConsented: hadConsent, partial: true, unfinished },
      };
    }
    if (hadEnrollment || hadConsent) {
      output.printSuccess('Unenrolled locally. Funnel messages still render; your install just no longer earns.');
      output.writeln('Note: server-side revocation happens on next contact with funnel.ruv.io — the backend endpoint is not yet live (ADR-317 Phase 1).');
    } else {
      output.writeln('Nothing to unenroll — no local enrollment record and no rev-share consent was set.');
    }
    return { success: true, data: { previouslyEnrolled: hadEnrollment, previouslyConsented: hadConsent } };
  },
};

const idSub: Command = {
  name: 'id',
  description: 'Print the pseudonymous funnel ID (exists only with telemetry consent)',
  action: async (): Promise<CommandResult> => {
    const id = getFunnelId();
    if (id) {
      output.writeln(id);
    } else {
      output.writeln('No funnel ID (telemetry consent not granted, or funnel data deleted).');
    }
    return { success: true, data: { id } };
  },
};

export const funnelCommand: Command = {
  name: 'funnel',
  description: 'Control the Cognitum lifecycle funnel surfaces (tips, enrollment, notices)',
  subcommands: [statusSub, disableSub, enableSub, acceptSub, openSub, enrollSub, earningsSub, unenrollSub, idSub, telemetrySub],
  examples: [
    { command: 'ruflo funnel status', description: 'Effective state + deciding source' },
    { command: 'ruflo funnel accept', description: 'Skip the 24h grace so rotation starts now' },
    { command: 'ruflo funnel open', description: 'Open the current promo URL in the browser' },
    { command: 'ruflo funnel enroll', description: 'Opt in to 50/50 rev share (ADR-317)' },
    { command: 'ruflo funnel earnings', description: 'Show accrued and paid balance' },
    { command: 'ruflo funnel disable', description: 'Turn off every funnel surface' },
  ],
  action: statusSub.action,
};

export default funnelCommand;
