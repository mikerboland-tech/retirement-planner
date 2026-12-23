// ── shared calc engine (loaded via <script src="engine.js"> in mobile.html) ──
const PlannerEngine = (typeof window !== 'undefined' && window.PlannerEngine) || {};
const {
  MAX_AGE, BROKERAGE_COST_BASIS_ESTIMATE, MAX_ITERATIONS_FOR_TAX_CALC, MONTE_CARLO_TAX_ESTIMATE, SAVE_DEBOUNCE_MS, PRE_TAX_TYPES, ROTH_TYPES, BROKERAGE_TYPES, HSA_TYPES, isPreTaxAccount, isRothAccount, isBrokerageAccount, isHSAAccount, FEDERAL_TAX_BRACKETS_2026, STANDARD_DEDUCTION_2026, STATE_TAX_RATES, STATES_EXEMPT_RETIREMENT_INCOME, STATES_EXEMPT_ALL_RETIREMENT_DISTRIBUTIONS, STATES_THAT_TAX_SS, ALABAMA_TAX_BRACKETS, ALABAMA_PERSONAL_EXEMPTION, ALABAMA_OVER_65_RETIREMENT_EXCLUSION, getAlabamaStandardDeduction, calculateAlabamaTax, FICA_SS_RATE, FICA_SS_WAGE_BASE_2025, FICA_MEDICARE_RATE, FICA_ADDITIONAL_MEDICARE_RATE, FICA_ADDITIONAL_MEDICARE_THRESHOLD, calculateFICA, RMD_FACTORS, IRMAA_THRESHOLDS_2025, SS_FULL_RETIREMENT_AGE, ACA_FPL_2025, QCD_ANNUAL_LIMIT, QCD_START_AGE, SS_EARNINGS_TEST_LIMIT_2025, SS_EARNINGS_TEST_FRA_LIMIT_2025, MEDICARE_PART_B_STANDARD_2025, calculateIRMAA, calculateIRMAASurcharge, calculateSSEarningsTestReduction, calculateSSBenefit, getRmdStartAge, getDefaultRothConversionWindow, calculateACASubsidy, calculateHealthcareExpenses, calculateRecurringExpenses, MEDICARE_PART_B_PREMIUM_2025, MEDICARE_PART_D_PREMIUM_2025, MEDICARE_SUPPLEMENT_PREMIUM_2025, MEDICARE_OOP_ANNUAL_2025, PRE_65_HEALTHCARE_ANNUAL_2025, MEDICAL_INFLATION_RATE, LTC_MONTHLY_ASSISTED_LIVING_2025, LTC_DEFAULT_DURATION_MONTHS, calculateFederalTax, calculateStateTax, calculateRMD, calculateSocialSecurityTaxableAmount, CAPITAL_GAINS_THRESHOLDS_2025, calculateCapitalGainsTax, calculateNIIT, computeProjections,
  planShortfall, breakingPoint, STRESS_DIMENSIONS, WITHDRAWAL_LED, withdrawalStrategyOf
} = PlannerEngine;

// React globals are provided by mobile.html
// Do not add import statements - this file runs in browser via Babel transform

// ============================================================================
// MOBILE PLANNER
// ============================================================================
// A standalone, simplified retirement planner for mobile: you enter your own
// numbers here, and they stay on the phone.
//
// Design philosophy:
//   - One screen of inputs, results update live underneath
//   - Use native HTML range sliders (great mobile UX, big touch targets)
//   - Single filer only; couples can mentally adjust by halving spending
//   - One synthetic portfolio account + one SS stream feeds the FULL engine
//   - Inputs auto-save to localStorage under a mobile-specific key, so a
//     refresh restores them (see LOCAL PERSISTENCE below). This line used to say
//     the opposite; persistence was added later and the claim was left behind.
//
// This file does NOT import or share state with the desktop version.
// They live side-by-side as independent apps at separate URLs.
// ============================================================================

// ============================================
// CONSTANTS - Extracted magic numbers and repeated arrays
// ============================================

// ── LOCAL PERSISTENCE ───────────────────────────────────────────────────────
// The mobile app auto-saves your inputs to localStorage and restores them on the next visit,
// so you don't have to re-enter parameters every time. Stored under a mobile-specific key
// (separate from the desktop planner's data). Best-effort: silently no-ops if storage is
// unavailable (e.g. Safari Private Mode) or the data can't be parsed.
const MOBILE_STORAGE_KEY = 'retirementWhatIf_mobile_v1';

// Schema version for the persisted mobile state. Bump and add a migration
// entry whenever the saved shape changes incompatibly.
const MOBILE_SCHEMA_VERSION = 1;
const mobileMigrations = {
  // Example: 2: (data) => ({ ...data, newField: defaultValue }),
};

const isQuotaError = (e) => !!e && (
  e.name === 'QuotaExceededError' ||
  e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
  e.code === 22 || e.code === 1014
);

const loadMobileState = () => {
  try {
    const raw = localStorage.getItem(MOBILE_STORAGE_KEY);
    if (!raw) return {};
    let data = JSON.parse(raw);
    let version = (data && typeof data.schemaVersion === 'number') ? data.schemaVersion : 0;
    while (version < MOBILE_SCHEMA_VERSION) {
      const next = version + 1;
      const migrate = mobileMigrations[next];
      if (!migrate) break;
      data = migrate(data);
      version = next;
    }
    if (data && typeof data === 'object') data.schemaVersion = MOBILE_SCHEMA_VERSION;
    return data || {};
  } catch (e) {
    return {};
  }
};

// Returns {ok, quota} so callers can surface failures (e.g. quota exhaustion)
// instead of silently losing writes.
const saveMobileState = (state) => {
  try {
    const payload = (state && typeof state === 'object') ? { ...state, schemaVersion: MOBILE_SCHEMA_VERSION } : state;
    localStorage.setItem(MOBILE_STORAGE_KEY, JSON.stringify(payload));
    return { ok: true };
  } catch (e) {
    return { ok: false, quota: isQuotaError(e) };
  }
};



// ============================================================================
// MOBILE UI
// ============================================================================

// Formatters tailored for mobile (shorter strings, larger units)
const fmt = (n) => {
  if (n == null || isNaN(n)) return '—';
  if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  if (Math.abs(n) >= 1e3) return '$' + (n / 1e3).toFixed(0) + 'K';
  return '$' + Math.round(n).toLocaleString();
};
const fmtFull = (n) => {
  if (n == null || isNaN(n)) return '—';
  return '$' + Math.round(n).toLocaleString();
};

// A labeled slider row. Mobile-friendly: large hit target, value badge on the right.
function SliderRow({ label, value, onChange, min, max, step = 1, format }) {
  const displayValue = format ? format(value) : value;
  return (
    <div className="py-2">
      <div className="flex items-baseline justify-between mb-1.5">
        <span className="text-sm text-slate-300 font-medium">{label}</span>
        <span className="text-base text-emerald-400 font-semibold tabular-nums">{displayValue}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full h-3 rounded-lg appearance-none cursor-pointer bg-slate-700 accent-emerald-500"
        style={{ touchAction: 'manipulation' }}
      />
    </div>
  );
}

// A labeled number input for amounts that need precise typing.
function MoneyInput({ label, value, onChange, hint }) {
  return (
    <div className="py-2">
      <label className="block text-sm text-slate-300 font-medium mb-1">{label}</label>
      <div className="relative">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500">$</span>
        <input
          type="number"
          inputMode="decimal"
          value={value === 0 ? '' : value}
          onChange={(e) => onChange(Number(e.target.value) || 0)}
          onFocus={(e) => e.target.select()}
          placeholder="0"
          className="w-full pl-7 pr-3 py-2.5 bg-slate-800 border border-slate-700 rounded-lg text-base text-slate-100 focus:outline-none focus:border-emerald-500"
        />
      </div>
      {hint && <p className="text-xs text-slate-500 mt-1">{hint}</p>}
    </div>
  );
}

// A compact result card. Big number, label below.
function ResultCard({ label, value, sublabel, color = 'emerald' }) {
  const colorClass = {
    emerald: 'text-emerald-400',
    amber: 'text-amber-400',
    sky: 'text-sky-400',
    red: 'text-red-400',
    purple: 'text-purple-400',
  }[color] || 'text-emerald-400';
  return (
    <div className="bg-slate-800/60 border border-slate-700 rounded-lg p-3">
      <div className="text-xs text-slate-400 uppercase tracking-wide">{label}</div>
      <div className={`text-xl font-bold ${colorClass} tabular-nums mt-0.5`}>{value}</div>
      {sublabel && <div className="text-xs text-slate-500 mt-0.5">{sublabel}</div>}
    </div>
  );
}

// Tiny inline sparkline showing portfolio over time.
// Uses SVG, no external library. Renders a smooth filled area.
function Sparkline({ data, retirementAge }) {
  if (!data || data.length === 0) return null;
  const width = 320;
  const height = 80;
  const padding = 4;
  
  const values = data.map(d => d.totalPortfolio);
  const ages = data.map(d => d.myAge);
  const maxV = Math.max(...values, 1);
  const minV = 0;
  const minAge = Math.min(...ages);
  const maxAge = Math.max(...ages);
  
  const xOf = (age) => padding + ((age - minAge) / (maxAge - minAge)) * (width - 2 * padding);
  const yOf = (v) => padding + (1 - (v - minV) / (maxV - minV)) * (height - 2 * padding);
  
  const linePath = data.map((d, i) => `${i === 0 ? 'M' : 'L'} ${xOf(d.myAge).toFixed(1)} ${yOf(d.totalPortfolio).toFixed(1)}`).join(' ');
  const fillPath = `${linePath} L ${xOf(maxAge).toFixed(1)} ${height - padding} L ${xOf(minAge).toFixed(1)} ${height - padding} Z`;
  const retirementX = xOf(retirementAge);
  
  return (
    <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="block">
      <defs>
        <linearGradient id="sparkFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#10b981" stopOpacity="0.6" />
          <stop offset="100%" stopColor="#10b981" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={fillPath} fill="url(#sparkFill)" />
      <path d={linePath} fill="none" stroke="#10b981" strokeWidth="2" />
      {/* Retirement age marker */}
      <line x1={retirementX} y1={padding} x2={retirementX} y2={height - padding} stroke="#fbbf24" strokeWidth="1" strokeDasharray="3 3" opacity="0.7" />
    </svg>
  );
}

// A collapsible income stream section. Header shows the stream name + its current annual
// contribution. When the toggle is off, the body is hidden — keeping the inputs panel short
// for users who only have one or two streams. When on, shows amount, start age, and COLA toggle.
//
// Layout note: each section is its own visually distinct block (subtle border, label color).
// Three of these stacked vertically is about 2/3 of a screen when all enabled, less when off.
function IncomeStreamSection({ title, accentColor, enabled, onToggle, annualPreview, children }) {
  const accentClass = {
    sky: 'border-sky-700/40 bg-sky-900/10',
    violet: 'border-violet-700/40 bg-violet-900/10',
    cyan: 'border-cyan-700/40 bg-cyan-900/10',
  }[accentColor] || 'border-slate-700 bg-slate-800/40';
  const labelClass = {
    sky: 'text-sky-300',
    violet: 'text-violet-300',
    cyan: 'text-cyan-300',
  }[accentColor] || 'text-slate-300';
  
  return (
    <div className={`rounded-lg border ${accentClass} p-3 mb-2`}>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          {/* Toggle switch */}
          <button
            onClick={() => onToggle(!enabled)}
            role="switch"
            aria-checked={enabled}
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${enabled ? 'bg-emerald-600' : 'bg-slate-700'}`}
          >
            <span className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${enabled ? 'translate-x-5' : 'translate-x-0.5'}`} />
          </button>
          <span className={`text-sm font-semibold ${labelClass}`}>{title}</span>
        </div>
        {enabled && annualPreview != null && (
          <span className="text-sm text-emerald-400 font-medium tabular-nums">
            {annualPreview > 0 ? `$${Math.round(annualPreview).toLocaleString()}/yr` : '—'}
          </span>
        )}
      </div>
      {enabled && <div className="mt-2 pt-2 border-t border-slate-700/40">{children}</div>}
    </div>
  );
}

// A simple toggle row used inside an IncomeStreamSection (for the COLA toggle).
// Compact, designed to fit alongside other compact controls.
// ── WHAT BREAKS FIRST ───────────────────────────────────────────────────────
// The desktop app carries three long-form reports. Only this one ports: the
// other two are about inputs mobile does not collect. The Widow's Year is the
// tax cliff a surviving spouse walks into when filing turns from joint to
// single, and mobile is single-filer with no spouse in the model at all — there
// is no transition to report on. The Roth Roadmap is a schedule for moving money
// from pre-tax to Roth, and mobile has one blended portfolio rather than the
// bucket split that report is entirely about. Rendering either here would mean
// inventing a household the user never entered.
//
// What Breaks First needs only a projection and the levers mobile already has,
// so it ports honestly — and it is the one that answers the question people
// actually pull out a phone to ask.
//
// The edges come from the engine's own bisection, so a number here and the same
// number on desktop are produced by the same code rather than by two
// implementations that agree until they don't.
function BreakingPointPanel({ ctx, projections, retirementAge }) {
  const [open, setOpen] = useState(false);
  const [edges, setEdges] = useState(null);
  const [busy, setBusy] = useState(false);

  const ledger = useMemo(
    () => (planShortfall ? planShortfall(projections, { retirementAge }) : null),
    [projections, retirementAge]);

  // Three bisections is roughly fifty projections. Fast on a laptop, not
  // necessarily on a phone, so it runs on demand rather than on every keystroke —
  // and the inputs above change constantly on a slider-driven UI.
  const findEdges = () => {
    if (!breakingPoint) return;
    setBusy(true);
    setTimeout(() => {
      try {
        setEdges({
          returnDrop: breakingPoint(ctx, 'returnDrop'),
          inflation: breakingPoint(ctx, 'inflation'),
          // A withdrawal-led strategy sets spending itself; the target this
          // would vary does nothing, so there is no edge to find.
          spending: WITHDRAWAL_LED && WITHDRAWAL_LED.has(withdrawalStrategyOf(ctx.pi)) ? null : breakingPoint(ctx, 'spending'),
        });
      } catch (e) {
        setEdges({ error: e.message });
      }
      setBusy(false);
    }, 30);
  };

  if (!ledger) return null;
  const fmt = (n) => '$' + Math.round(n || 0).toLocaleString('en-US');
  const survives = !ledger.fails;

  return (
    <div className="mt-3">
      <button
        onClick={() => { setOpen(!open); if (!open && !edges) findEdges(); }}
        className="w-full py-2.5 text-sm text-slate-400 border border-slate-700 rounded-lg active:bg-slate-800 transition-colors"
      >
        {open ? '▲ Hide what breaks first' : '▼ What breaks first?'}
      </button>

      {open && (
        <div className="mt-3 space-y-3 text-sm bg-slate-800/40 border border-slate-700 rounded-lg p-3">
          {/* The verdict, before any of the diagnostics. */}
          <div>
            <div className={survives ? 'text-emerald-300 font-semibold' : 'text-red-300 font-semibold'}>
              {survives ? 'The plan funds every year' : `Short in ${ledger.shortYearCount} year${ledger.shortYearCount === 1 ? '' : 's'}`}
            </div>
            {!survives && ledger.firstShortYear && (
              <div className="text-slate-400 text-xs mt-1">
                First shortfall at age {ledger.firstShortYear.myAge}
                {ledger.worstYear && <> · worst is {fmt(ledger.worstYear.unfundedShortfall)} at age {ledger.worstYear.myAge}</>}
              </div>
            )}
            {/* A plan can be short for a while and fully funded again once a
                pension or Social Security starts. A legacy figure hides that
                completely, which is why it is called out rather than folded in. */}
            {!survives && ledger.recovers && (
              <div className="text-amber-300 text-xs mt-1">
                It recovers — income starting later covers spending from age {(ledger.lastShortYear || {}).myAge + 1} on.
              </div>
            )}
            {survives && ledger.depletedYear && (
              <div className="text-amber-300 text-xs mt-1">
                Every year is funded, but the portfolio hits zero at age {ledger.depletedYear.myAge} and income carries it from there.
              </div>
            )}
          </div>

          <div className="border-t border-slate-700 pt-3">
            <div className="text-slate-300 font-medium mb-1">How much room is there?</div>
            <p className="text-[11px] text-slate-500 mb-2 leading-relaxed">
              Each row is the value at which this plan gives way, with everything else held where it is — not a guess at what is likely.
            </p>
            {busy && <div className="text-slate-500 text-xs">Finding the edges…</div>}
            {edges && edges.error && <div className="text-red-300 text-xs">Could not compute: {edges.error}</div>}
            {edges && !edges.error && (
              <div className="space-y-2">
                <EdgeRow label="Return shortfall it survives"
                         edge={edges.returnDrop}
                         format={(v) => `${(v * 100).toFixed(1)} pts below ${'' + (ctx.accts[0] ? (ctx.accts[0].cagr * 100).toFixed(1) : '?')}%`} />
                <EdgeRow label="Inflation it survives"
                         edge={edges.inflation}
                         format={(v) => `${(v * 100).toFixed(1)}%`} />
                <EdgeRow label="Spending it supports"
                         edge={edges.spending}
                         format={(v) => fmt(v) + '/yr'} />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// One edge, and it has three outcomes rather than two — printing a number for all
// of them would be wrong in two of the three cases.
//
//   alreadyFails  — the plan is short as it stands, so there is no cushion to
//                   measure. Reporting the range's endpoint here would show a
//                   comfortable margin for a plan that is already failing.
//   survivesRange — nothing inside the tested range breaks it. That is a real
//                   answer, not a missing one.
//   otherwise     — `value` is the last value that survives, stated
//                   conservatively by the engine's bisection.
function EdgeRow({ label, edge, format }) {
  if (!edge) return null;
  return (
    <div className="flex justify-between items-baseline gap-3">
      <span className="text-slate-400 text-xs">{label}</span>
      <span className="tabular-nums text-xs text-right">
        {edge.alreadyFails
          ? <span className="text-red-300">already short</span>
          : edge.survivesRange
            ? <span className="text-emerald-300">holds throughout</span>
            : <span className="text-slate-200">{format(edge.value)}</span>}
      </span>
    </div>
  );
}

function ToggleRow({ label, value, onChange, hint }) {
  return (
    <div className="flex items-center justify-between py-1.5">
      <div className="flex-1 pr-3">
        <div className="text-sm text-slate-300">{label}</div>
        {hint && <div className="text-[11px] text-slate-500">{hint}</div>}
      </div>
      <button
        onClick={() => onChange(!value)}
        role="switch"
        aria-checked={value}
        className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors flex-shrink-0 ${value ? 'bg-emerald-600' : 'bg-slate-600'}`}
      >
        <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${value ? 'translate-x-4' : 'translate-x-0.5'}`} />
      </button>
    </div>
  );
}


// ── ONE SCREEN ──────────────────────────────────────────────────────────────
// Until v2.55.0 the phone had two views: this one, and a "My plan" view that
// read the plan saved by the full version in the same browser. But a phone
// keeps its own storage, so on a phone that plan was usually not the reader's
// at all — the full version saves a sample plan the moment it is first opened,
// and the "Switch to full desktop version" link below opens it — while the view
// that could actually hold someone's numbers was labelled a "quick what-if".
// There is one view now, and the numbers in it are the reader's.

// The example a first visit opens on — one table, so the screen can tell
// whether the numbers on it are still the example or are the reader's.
const MOBILE_DEFAULTS = {
  currentAge: 45,
  retirementAge: 65,
  legacyAge: 90,
  portfolio: 250000,
  annualContribution: 20000,
  contributionMode: 'fixed',
  currentSalary: 80000,
  contributionPercent: 10,
  desiredSpending: 60000,
  cagr: 7,
  inflationRate: 3,
  ssEnabled: true,
  ssMonthly: 2500,
  ssClaimAge: 67,
  ssCola: true,
  pensionEnabled: false,
  pensionAnnual: 0,
  pensionStartAge: 65,
  pensionCola: false,
  otherEnabled: false,
  otherAnnual: 0,
  otherStartAge: 65,
  otherEndAge: 90,
  otherCola: true,
  withdrawalStrategy: 'target',
  strategyRate: 4,
};

// The full version's seven withdrawal strategies, in its order, named for a
// phone. The engine runs them; this is only what the picker says.
const MOBILE_STRATEGIES = [
  { id: 'target', label: 'Spend my target', hint: 'Spend the amount above each year, rising with inflation. The plan finds the withdrawal that pays for it.' },
  { id: 'guardrails', label: 'Guardrails (Guyton-Klinger)', hint: 'Your target, cut 10% when markets fall well behind the plan and raised 10% when they run well ahead.' },
  { id: 'constant', label: 'The 4% rule', hint: 'A set share of the portfolio in the first year, then the same dollars plus inflation every year.' },
  { id: 'percent', label: 'Fixed percentage', hint: 'The same share of whatever the portfolio holds each year. Never runs out; spending moves with markets.' },
  { id: 'rmd', label: 'RMD method', hint: 'The portfolio divided by the IRS life-expectancy divisor for your age. Low at first, rising with age.' },
  { id: 'vanguard', label: 'Vanguard dynamic', hint: 'A share of the portfolio, with each year’s change held between +5% and −2.5% after inflation.' },
  { id: 'vpw', label: 'Variable percentage (VPW)', hint: 'The payment that would spend the portfolio evenly to age 100, worked out again each year.' },
];
const strategyHasRate = (id) => id === 'constant' || id === 'percent' || id === 'vanguard';

function MobilePlanner() {
  // === Inputs (state) ===
  // Restore saved inputs once (synchronous localStorage read) and use each as the initial
  // value, falling back to the default when a field isn't present in saved data.
  const saved = useMemo(() => loadMobileState(), []);
  // The year the current age was entered. The plan counts from this calendar
  // year, so a saved age has to move with it (the desktop asks the same thing;
  // see agesBehind there). Saves from before this existed are from 2026.
  const thisYear = new Date().getFullYear();
  const [ageYear, setAgeYear] = useState(saved.ageYear ?? (saved.currentAge === undefined ? thisYear : 2026));
  const [currentAge, setCurrentAgeValue] = useState(saved.currentAge ?? MOBILE_DEFAULTS.currentAge);
  const setCurrentAge = (v) => { setCurrentAgeValue(v); setAgeYear(thisYear); };
  const [retirementAge, setRetirementAge] = useState(saved.retirementAge ?? MOBILE_DEFAULTS.retirementAge);
  const [legacyAge, setLegacyAge] = useState(saved.legacyAge ?? MOBILE_DEFAULTS.legacyAge);
  const [portfolio, setPortfolio] = useState(saved.portfolio ?? MOBILE_DEFAULTS.portfolio);
  const [annualContribution, setAnnualContribution] = useState(saved.annualContribution ?? MOBILE_DEFAULTS.annualContribution);
  // Percent-of-salary contribution mode. Missing in saved → 'fixed' for backwards-compat.
  // In 'percent' mode, the engine reads myEarnedIncome from the salary stream we inject below
  // and computes contribution = salary × (contributionPercent / 100) each year, so the
  // contribution automatically tracks salary COLA instead of silently shrinking in real terms.
  const [contributionMode, setContributionMode] = useState(saved.contributionMode ?? MOBILE_DEFAULTS.contributionMode);
  const [currentSalary, setCurrentSalary] = useState(saved.currentSalary ?? MOBILE_DEFAULTS.currentSalary);
  const [contributionPercent, setContributionPercent] = useState(saved.contributionPercent ?? MOBILE_DEFAULTS.contributionPercent);
  const [desiredSpending, setDesiredSpending] = useState(saved.desiredSpending ?? MOBILE_DEFAULTS.desiredSpending);
  const [cagr, setCagr] = useState(saved.cagr ?? MOBILE_DEFAULTS.cagr);
  const [inflationRate, setInflationRate] = useState(saved.inflationRate ?? MOBILE_DEFAULTS.inflationRate);
  
  // Three income streams: Social Security, Pension, Other.
  // Each has: enabled flag (so user can zero one out cleanly), amount, start age, and inflation toggle.
  // - SS uses PIA (monthly benefit at FRA) since that's what ssa.gov gives you.
  // - Pension and Other use direct annual amounts.
  // - Defaults reflect typical real-world behavior:
  //     SS: COLA on (Social Security has annual COLA)
  //     Pension: COLA off (most private pensions are not inflation-adjusted)
  //     Other: COLA on (rentals, royalties, part-time work roughly track inflation)
  const [ssEnabled, setSsEnabled] = useState(saved.ssEnabled ?? MOBILE_DEFAULTS.ssEnabled);
  const [ssMonthly, setSsMonthly] = useState(saved.ssMonthly ?? MOBILE_DEFAULTS.ssMonthly);
  const [ssClaimAge, setSsClaimAge] = useState(saved.ssClaimAge ?? MOBILE_DEFAULTS.ssClaimAge);
  const [ssCola, setSsCola] = useState(saved.ssCola ?? MOBILE_DEFAULTS.ssCola);
  
  const [pensionEnabled, setPensionEnabled] = useState(saved.pensionEnabled ?? MOBILE_DEFAULTS.pensionEnabled);
  const [pensionAnnual, setPensionAnnual] = useState(saved.pensionAnnual ?? MOBILE_DEFAULTS.pensionAnnual);
  const [pensionStartAge, setPensionStartAge] = useState(saved.pensionStartAge ?? MOBILE_DEFAULTS.pensionStartAge);
  const [pensionCola, setPensionCola] = useState(saved.pensionCola ?? MOBILE_DEFAULTS.pensionCola);
  
  const [otherEnabled, setOtherEnabled] = useState(saved.otherEnabled ?? MOBILE_DEFAULTS.otherEnabled);
  const [otherAnnual, setOtherAnnual] = useState(saved.otherAnnual ?? MOBILE_DEFAULTS.otherAnnual);
  const [otherStartAge, setOtherStartAge] = useState(saved.otherStartAge ?? MOBILE_DEFAULTS.otherStartAge);
  const [otherEndAge, setOtherEndAge] = useState(saved.otherEndAge ?? MOBILE_DEFAULTS.otherEndAge);
  const [otherCola, setOtherCola] = useState(saved.otherCola ?? MOBILE_DEFAULTS.otherCola);
  
  const [withdrawalStrategy, setWithdrawalStrategy] = useState(saved.withdrawalStrategy ?? MOBILE_DEFAULTS.withdrawalStrategy);
  const [strategyRate, setStrategyRate] = useState(saved.strategyRate ?? MOBILE_DEFAULTS.strategyRate);
  // The five that set spending from the portfolio, leaving the target unused.
  const strategyLeads = !!(WITHDRAWAL_LED && WITHDRAWAL_LED.has(withdrawalStrategy));

  const [showDetails, setShowDetails] = useState(false);

  // Auto-save all inputs to localStorage (debounced) whenever any of them change, so the app
  // remembers your parameters between visits. showDetails is a view toggle, not a parameter,
  // so it's intentionally excluded.
  const saveInputs = () => saveMobileState({
      currentAge, ageYear, retirementAge, legacyAge, portfolio, annualContribution, desiredSpending,
      contributionMode, currentSalary, contributionPercent,
      cagr, inflationRate, ssEnabled, ssMonthly, ssClaimAge, ssCola,
      pensionEnabled, pensionAnnual, pensionStartAge, pensionCola,
      otherEnabled, otherAnnual, otherStartAge, otherEndAge, otherCola,
      withdrawalStrategy, strategyRate,
  });
  const saveInputsRef = useRef(saveInputs);
  saveInputsRef.current = saveInputs;
  // Leaving the page saves at once; a phone may never let the timer below fire.
  // Only when a save is waiting, so an idle page never writes over another tab.
  const saveTimer = useRef(null);
  useEffect(() => {
    const saveNow = () => {
      if (!saveTimer.current) return;
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
      saveInputsRef.current();
    };
    const onHide = () => { if (document.visibilityState === 'hidden') saveNow(); };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', saveNow);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', saveNow);
    };
  }, []);
  useEffect(() => {
    saveTimer.current = setTimeout(() => { saveTimer.current = null; saveInputsRef.current(); }, SAVE_DEBOUNCE_MS);
    return () => clearTimeout(saveTimer.current);
  }, [currentAge, ageYear, retirementAge, legacyAge, portfolio, annualContribution, desiredSpending,
      contributionMode, currentSalary, contributionPercent,
      cagr, inflationRate, ssEnabled, ssMonthly, ssClaimAge, ssCola,
      pensionEnabled, pensionAnnual, pensionStartAge, pensionCola,
      otherEnabled, otherAnnual, otherStartAge, otherEndAge, otherCola,
      withdrawalStrategy, strategyRate]);
  
  // Still the example until any input moves off it.
  const isExample = Object.keys(MOBILE_DEFAULTS).every(k => ({
    currentAge, retirementAge, legacyAge, portfolio, annualContribution, contributionMode, currentSalary,
    contributionPercent, desiredSpending, cagr, inflationRate, ssEnabled, ssMonthly, ssClaimAge, ssCola,
    pensionEnabled, pensionAnnual, pensionStartAge, pensionCola,
    otherEnabled, otherAnnual, otherStartAge, otherEndAge, otherCola,
    withdrawalStrategy, strategyRate,
  })[k] === MOBILE_DEFAULTS[k]);

  const birthYear = new Date().getFullYear() - currentAge;
  
  // === Run the engine ===
  // Build minimal personalInfo/accounts/streams from the simple inputs.
  // Use useMemo so calc only re-runs when inputs change.
  const { projections, stressCtx, retirementProj, legacyProj, sustainableAnnual, ssAnnual, pensionFirstYear, otherFirstYear, guaranteedAtRetirement } = useMemo(() => {
    const pi = {
      myAge: currentAge,
      myBirthYear: birthYear,
      myRetirementAge: retirementAge,
      myLifeExpectancy: legacyAge,
      legacyAge: legacyAge,
      filingStatus: 'single',
      state: 'Alabama', // Engine keys on full state names; 'CA' silently fell through to 0% tax
      currentExpenses: desiredSpending,
      desiredRetirementIncome: desiredSpending,
      inflationRate: inflationRate / 100,
      survivorModelEnabled: false,
      survivorSpendingFactor: 0.75,
      rothConversionAmount: 0,
      rothConversionBracket: '',
      rothConversionStartAge: 0,
      rothConversionEndAge: 0,
      charitableGivingPercent: 0,
      healthcareModel: 'none', // Engine reads pi.healthcareModel (enum). The old healthcareModelEnabled key was ignored, so healthcare costs were billed by default on mobile (B11).
      // Stated rather than inferred: long-term care is its own switch in the
      // engine, and the bracket-fill withdrawal order is off. This gut-check
      // has no controls for either, so neither may quietly bill or reorder.
      ltcModel: 'none',
      withdrawalBracketFill: '',
      withdrawalStrategy,
      spendingGuardrailsEnabled: withdrawalStrategy === 'guardrails',
      strategyRatePct: strategyRate / 100,
    };
    // In percent mode the engine reads owner salary from the earned_income stream we inject
    // below and computes contribution = salary × employeePercent each year (with salary COLA).
    // In fixed mode we pass the $ amount and let it stay flat in nominal $.
    const isPercent = contributionMode === 'percent';
    const accounts = [isPercent ? {
      id: 1,
      name: 'Portfolio',
      type: '401k',
      balance: portfolio,
      contributionMode: 'percent',
      employeePercent: contributionPercent / 100,
      employerMatchPercent: 0,
      cagr: cagr / 100,
      startAge: currentAge,
      stopAge: retirementAge,
      owner: 'me',
    } : {
      id: 1,
      name: 'Portfolio',
      type: '401k',
      balance: portfolio,
      contribution: annualContribution,
      contributionGrowth: 0,
      cagr: cagr / 100,
      startAge: currentAge,
      stopAge: retirementAge,
      owner: 'me',
    }];
    
    // Build the income streams array based on which are enabled.
    // The COLA toggle controls whether the stream inflates year-over-year:
    //   - COLA on:  stream uses 2.5% (SS-like) for SS, or matches user inflationRate for others.
    //                Since the engine treats `cola` as a fixed rate, we set it to the user's inflation
    //                rate so the stream maintains real purchasing power. Special case for SS: it has
    //                its own COLA tradition close to but not identical to CPI; we use the same rate
    //                as inflation for simplicity rather than introducing a separate slider.
    //   - COLA off: cola = 0, meaning the stream is fixed in nominal dollars and shrinks in real terms.
    const inflationFraction = inflationRate / 100;
    const streams = [];

    // In percent mode the engine needs an earned_income stream to read myEarnedIncome from.
    // Salary grows at the user's inflation rate (close enough to typical wage COLA for this
    // mobile what-if). endAge = retirementAge - 1 so the stream ends the year before retirement,
    // matching the account's stopAge (which is exclusive in the engine's contribution loop).
    if (isPercent && currentSalary > 0) {
      streams.push({
        id: 9,
        type: 'earned_income',
        owner: 'me',
        amount: currentSalary,
        cola: inflationFraction,
        startAge: currentAge,
        endAge: Math.max(currentAge, retirementAge - 1),
      });
    }

    let annualSS = 0;
    if (ssEnabled && ssMonthly > 0) {
      annualSS = calculateSSBenefit(ssMonthly, ssClaimAge, birthYear) * 12;
      if (annualSS > 0) {
        streams.push({
          id: 10,
          type: 'social_security',
          owner: 'me',
          amount: annualSS,
          cola: ssCola ? inflationFraction : 0,
          startAge: ssClaimAge,
          endAge: legacyAge,
          pia: ssMonthly,
        });
      }
    }
    
    // Pension: treat as the engine's "pension" type — fully taxable ordinary income, no FICA.
    if (pensionEnabled && pensionAnnual > 0) {
      streams.push({
        id: 11,
        type: 'pension',
        owner: 'me',
        amount: pensionAnnual,
        cola: pensionCola ? inflationFraction : 0,
        startAge: pensionStartAge,
        endAge: legacyAge,
      });
    }
    
    // Other: also use "pension" type for tax treatment (ordinary income, no FICA).
    // This is conservative — slightly overstates tax for rentals (which often have depreciation),
    // slightly understates for part-time work (no FICA modeled). Mobile tool, simplification accepted.
    if (otherEnabled && otherAnnual > 0) {
      streams.push({
        id: 12,
        type: 'pension',
        owner: 'me',
        amount: otherAnnual,
        cola: otherCola ? inflationFraction : 0,
        startAge: otherStartAge,
        endAge: otherEndAge,
      });
    }
    
    let proj = [];
    try {
      proj = computeProjections(pi, accounts, streams, [], [], []);
    } catch (e) {
      console.error('Projection error:', e);
      return { projections: [], stressCtx: null, retirementProj: null, legacyProj: null, sustainableAnnual: 0, ssAnnual: 0, pensionFirstYear: 0, otherFirstYear: 0, guaranteedAtRetirement: 0 };
    }
    
    const retirementProj = proj.find(p => p.myAge === retirementAge) || null;
    const legacyProj = proj.find(p => p.myAge === legacyAge) || null;
    
    // Guaranteed income at retirement = sum of all streams active in that year (nominal $$)
    const guaranteedAtRetirement = Math.round(
      (retirementProj?.socialSecurity || 0) +
      (retirementProj?.pension || 0)
    );
    
    // Sustainable annual spending = 4% of portfolio at retirement + guaranteed income at retirement
    const safe4 = (retirementProj?.totalPortfolio || 0) * 0.04;
    const sustainableAnnual = Math.round(safe4 + guaranteedAtRetirement);
    
    // First-year values (today's-dollar equivalents): grab the projection at each stream's start age
    // to show users what their stream actually pays out when it begins. Then deflate back to today's $.
    // Actually simpler: show the user the today's-dollar values they entered, since those are easier
    // to reason about. The nominal future values are visible in the details panel via the engine's output.
    const pensionFirstYear = pensionEnabled ? Math.round(pensionAnnual) : 0;
    const otherFirstYear = otherEnabled ? Math.round(otherAnnual) : 0;
    
    return {
      projections: proj,
      // The same inputs the projection above was built from, in the shape the
      // engine's bisection expects. Assembled here rather than in the panel so a
      // stress run and the headline projection can never be describing two
      // different plans.
      stressCtx: { pi, accts: accounts, streams, assetList: [], events: [], recurring: [] },
      retirementProj,
      legacyProj,
      sustainableAnnual,
      ssAnnual: Math.round(annualSS),
      pensionFirstYear,
      otherFirstYear,
      guaranteedAtRetirement,
    };
  }, [currentAge, retirementAge, legacyAge, portfolio, annualContribution, desiredSpending, cagr, inflationRate,
      // These three were missing, so switching to % of salary, or moving
      // either, left the results on the old projection until something else moved.
      contributionMode, currentSalary, contributionPercent,
      ssEnabled, ssMonthly, ssClaimAge, ssCola,
      pensionEnabled, pensionAnnual, pensionStartAge, pensionCola,
      otherEnabled, otherAnnual, otherStartAge, otherEndAge, otherCola,
      withdrawalStrategy, strategyRate,
      birthYear]);
  
  // Find depletion age (first year after retirement where portfolio hits 0)
  const depletionAge = useMemo(() => {
    if (!projections.length) return null;
    const dep = projections.find(p => p.myAge >= retirementAge && p.totalPortfolio <= 0);
    return dep ? dep.myAge : null;
  }, [projections, retirementAge]);
  
  // A theme CHOICE: 'dark', 'light' or one of the four dark looks
  // (PlannerTheme.CHOICES), as stamped on <html> by the pre-paint script.
  const [themeMode, setThemeMode] = useState(() => {
    try {
      const d = document.documentElement;
      if (d.getAttribute('data-theme') === 'light') return 'light';
      return PlannerTheme.normalizeChoice(d.getAttribute('data-look'));
    } catch (e) { return 'dark'; }
  });

  // Under a strategy, spending moves year to year. Its range in today's
  // dollars, so inflation alone does not read as a raise.
  const spendingRange = useMemo(() => {
    if (!strategyLeads) return null;
    const infl = inflationRate / 100;
    const years = projections.filter(p => p.myAge >= retirementAge && p.myAge <= legacyAge && (p.desiredIncome || 0) > 0)
      .map(p => ({ age: p.myAge, real: p.desiredIncome / Math.pow(1 + infl, p.myAge - currentAge) }));
    if (!years.length) return null;
    const low = years.reduce((a, b) => (b.real < a.real ? b : a));
    const high = years.reduce((a, b) => (b.real > a.real ? b : a));
    return { first: years[0], low, high };
  }, [strategyLeads, projections, retirementAge, legacyAge, currentAge, inflationRate]);
  const strategyInfo = MOBILE_STRATEGIES.find(s => s.id === withdrawalStrategy) || MOBILE_STRATEGIES[0];

  const yearsToRetirement = Math.max(0, retirementAge - currentAge);
  const planSurvives = depletionAge === null || depletionAge > legacyAge;
  const surplusAtLegacy = legacyProj?.totalPortfolio || 0;
  
  return (
    <div className="app-shell min-h-screen bg-slate-950 text-slate-100" style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
      {/* Header */}
      <header className="bg-slate-900 border-b border-slate-800 px-4 py-3 sticky top-0 z-10" style={{ paddingTop: 'max(0.75rem, env(safe-area-inset-top))' }}>
        <div className="flex items-baseline justify-between gap-2">
          <h1 className="text-lg font-bold text-slate-100">My Retirement Plan</h1>
          <div className="flex items-center gap-2">
            {/* Mobile draws no charts, so the whole theme switch is the CSS
                variable flip — no JS palette to keep in step. The preference is
                the same localStorage key the desktop uses, so a look chosen on
                one lands on the other. A native select, because on a phone it
                opens the system picker, which is the easiest list to use. */}
            <select
              value={themeMode}
              onChange={e => {
                const next = PlannerTheme.normalizeChoice(e.target.value);
                setThemeMode(next);
                try {
                  const d = document.documentElement;
                  if (next === 'light') d.setAttribute('data-theme', 'light');
                  else d.removeAttribute('data-theme');
                  if (PlannerTheme.LOOKS[next]) d.setAttribute('data-look', next);
                  else d.removeAttribute('data-look');
                  localStorage.setItem(PlannerTheme.STORAGE_KEY, next);
                } catch (e) { /* storage unavailable — the in-memory switch still holds */ }
              }}
              className="text-xs max-w-[7.5rem] bg-slate-800 border border-slate-700 rounded px-1.5 py-0.5 text-slate-300"
              aria-label="Look"
            >
              {PlannerTheme.CHOICES.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
            <span className="text-[10px] text-slate-600 tabular-nums">v{typeof window !== 'undefined' && window.APP_VERSION ? window.APP_VERSION : 'dev'}</span>
          </div>
        </div>
        <p className="text-xs text-slate-500">Your numbers, through the same engine as the full version</p>
      </header>

      {/* Until someone has entered anything, the numbers are an example, and
          the screen says so rather than letting a stranger's plan pass for
          theirs — the exact confusion that retired the second view. */}
      {isExample && (
        <div className="mx-4 mt-3 px-3 py-2 rounded-lg border border-sky-700/50 bg-sky-900/20 text-xs text-sky-200 leading-relaxed">
          These are example numbers. Replace them with yours below — the results update as you go,
          and everything stays on this phone.
        </div>
      )}

      {!isExample && ageYear < thisYear && (
        <div className="mx-4 mt-3 px-3 py-2 rounded-lg border border-amber-600/50 bg-amber-900/20 text-xs text-amber-200 leading-relaxed">
          It’s {thisYear}, and your age here is still {currentAge} from {ageYear}. Until it’s updated, retirement and
          Social Security land late. Check your portfolio balance too.
          <div className="flex gap-2 mt-2">
            <button onClick={() => setCurrentAge(currentAge + thisYear - ageYear)}
              className="px-3 py-1.5 rounded bg-amber-600 text-white font-semibold">Update to {currentAge + thisYear - ageYear}</button>
            <button onClick={() => setAgeYear(thisYear)}
              className="px-3 py-1.5 rounded border border-amber-600/50">{currentAge} is right</button>
          </div>
        </div>
      )}

      {/* Results panel — sticky-ish, lives at top of scrolling area */}
      <section className="px-4 py-3 bg-slate-900/50 border-b border-slate-800">
        <div className="grid grid-cols-2 gap-2 mb-3">
          <ResultCard
            label="You retire in"
            value={yearsToRetirement === 0 ? 'Now' : `${yearsToRetirement} yr${yearsToRetirement === 1 ? '' : 's'}`}
            sublabel={`Age ${retirementAge}`}
            color="sky"
          />
          <ResultCard
            label="Portfolio at retirement"
            value={fmt(retirementProj?.totalPortfolio)}
            sublabel="Inflation-adjusted up"
            color="emerald"
          />
          {strategyLeads ? (
            <ResultCard
              label="First-year spending"
              value={fmt(retirementProj?.desiredIncome)}
              sublabel={`Set by ${strategyInfo.label}`}
              color="amber"
            />
          ) : (
            <ResultCard
              label="Sustainable spending"
              value={fmt(sustainableAnnual)}
              sublabel="4% portfolio + income"
              color="amber"
            />
          )}
          <ResultCard
            label={planSurvives ? `Cushion at ${legacyAge}` : 'Portfolio runs out'}
            value={planSurvives ? fmt(surplusAtLegacy) : `Age ${depletionAge}`}
            sublabel={planSurvives ? 'Money outlives you' : 'Plan may fail'}
            color={planSurvives ? 'emerald' : 'red'}
          />
        </div>
        {/* Plan health pill */}
        <div className={`text-center text-xs font-medium py-1.5 px-3 rounded-full ${planSurvives ? 'bg-emerald-900/40 text-emerald-300' : 'bg-red-900/40 text-red-300'}`}>
          {planSurvives 
            ? `✓ Sustainable through age ${legacyAge}` 
            : `⚠ Portfolio depletes at age ${depletionAge} (before age ${legacyAge})`}
        </div>
        {/* Sparkline */}
        {projections.length > 0 && (
          <div className="mt-3">
            <Sparkline data={projections} retirementAge={retirementAge} />
            <div className="flex justify-between text-[10px] text-slate-500 mt-0.5">
              <span>Age {currentAge}</span>
              <span className="text-amber-500">↑ Retire {retirementAge}</span>
              <span>Age {legacyAge}</span>
            </div>
          </div>
        )}
      </section>
      
      {/* Inputs panel — scrolling area */}
      <section className="px-4 py-3 space-y-1">
        <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1">Your Situation</h2>
        
        <SliderRow label="Your age now" value={currentAge} onChange={setCurrentAge} min={18} max={75} />
        <SliderRow label="Retirement age" value={retirementAge} onChange={setRetirementAge} min={Math.max(currentAge, 50)} max={75} />
        <SliderRow label="Plan through age" value={legacyAge} onChange={setLegacyAge} min={75} max={100} />
        
        <MoneyInput label="Current portfolio total" value={portfolio} onChange={setPortfolio} hint="All your retirement & investment accounts combined" />

        {/* Contribution mode: $ fixed vs % of salary. Percent mode tracks salary COLA so a young
            saver's contribution doesn't silently shrink in real terms over a 40-year horizon. */}
        <div className="py-2">
          <div className="flex items-baseline justify-between mb-1.5">
            <span className="text-sm text-slate-300 font-medium">Contribution mode</span>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setContributionMode('fixed')}
              className={`flex-1 px-3 py-2 rounded-lg text-sm font-medium border transition-colors ${contributionMode !== 'percent' ? 'bg-emerald-600/30 text-emerald-300 border-emerald-500/60' : 'bg-slate-800 text-slate-400 border-slate-700 hover:text-slate-200'}`}
            >$ Fixed</button>
            <button
              type="button"
              onClick={() => setContributionMode('percent')}
              className={`flex-1 px-3 py-2 rounded-lg text-sm font-medium border transition-colors ${contributionMode === 'percent' ? 'bg-emerald-600/30 text-emerald-300 border-emerald-500/60' : 'bg-slate-800 text-slate-400 border-slate-700 hover:text-slate-200'}`}
            >% of salary</button>
          </div>
        </div>

        {contributionMode === 'percent' ? (
          <>
            <MoneyInput label="Current annual salary" value={currentSalary} onChange={setCurrentSalary} hint="Gross annual pay. Used to compute your $ contribution each year." />
            <SliderRow
              label="Contribution % (you + employer)"
              value={contributionPercent}
              onChange={setContributionPercent}
              min={0}
              max={25}
              step={0.5}
              format={(v) => `${v}%`}
            />
            <p className="text-[11px] text-emerald-400/80 -mt-1 mb-2 px-1 tabular-nums">
              Year 1: ${Math.round(currentSalary * contributionPercent / 100).toLocaleString()}/yr
              {' → '}
              Year {Math.max(1, retirementAge - currentAge)}: ${Math.round(currentSalary * Math.pow(1 + inflationRate / 100, Math.max(0, retirementAge - currentAge - 1)) * contributionPercent / 100).toLocaleString()}/yr
            </p>
          </>
        ) : (
          <MoneyInput label="Annual contributions" value={annualContribution} onChange={setAnnualContribution} hint="What you save each year (yours + employer match)" />
        )}

        <MoneyInput label="Desired annual spending" value={desiredSpending} onChange={setDesiredSpending}
          hint={strategyLeads
            ? `Not used while ${strategyInfo.label} sets your spending — kept for when you switch back.`
            : "What you want to spend each year in retirement (today's dollars)"} />

        <div className="py-2">
          <label htmlFor="m-strategy" className="block text-sm text-slate-300 font-medium mb-1">How you withdraw</label>
          <select id="m-strategy" value={withdrawalStrategy} onChange={e => setWithdrawalStrategy(e.target.value)}
            className="w-full px-3 py-2.5 bg-slate-800 border border-slate-700 rounded-lg text-base text-slate-100 focus:outline-none focus:border-emerald-500"
            aria-label="Withdrawal strategy">
            {MOBILE_STRATEGIES.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
          </select>
          <p className="text-xs text-slate-500 mt-1">{strategyInfo.hint}</p>
        </div>
        {strategyHasRate(withdrawalStrategy) && (
          <SliderRow
            label={withdrawalStrategy === 'constant' ? 'First-year withdrawal' : 'Withdrawal each year'}
            value={strategyRate}
            onChange={setStrategyRate}
            min={2}
            max={8}
            step={0.1}
            format={(v) => `${v.toFixed(1)}% of portfolio`}
          />
        )}
        
        <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1 mt-4">Assumptions</h2>
        <SliderRow label="Investment return (CAGR)" value={cagr} onChange={setCagr} min={2} max={12} step={0.5} format={(v) => `${v}%`} />
        <SliderRow label="Inflation rate" value={inflationRate} onChange={setInflationRate} min={1} max={6} step={0.5} format={(v) => `${v}%`} />
        
        <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1 mt-4">Retirement Income Streams</h2>
        <p className="text-[11px] text-slate-500 mb-2">Income you'll receive in retirement that isn't from your portfolio. Toggle each one on/off and configure.</p>
        
        {/* Social Security — uses PIA-based engine math */}
        <IncomeStreamSection
          title="Social Security"
          accentColor="sky"
          enabled={ssEnabled}
          onToggle={setSsEnabled}
          annualPreview={ssEnabled ? ssAnnual : null}
        >
          <MoneyInput
            label="Monthly benefit at FRA (PIA)"
            value={ssMonthly}
            onChange={setSsMonthly}
            hint="See ssa.gov for your PIA estimate"
          />
          <SliderRow
            label="Claim age"
            value={ssClaimAge}
            onChange={setSsClaimAge}
            min={62}
            max={70}
            format={(v) => v === 67 ? '67 (FRA)' : String(v)}
          />
          <ToggleRow
            label="Inflation-adjusted (COLA)"
            value={ssCola}
            onChange={setSsCola}
            hint="SS has annual COLA — usually leave on"
          />
        </IncomeStreamSection>
        
        {/* Pension — flat annual amount, defaults to COLA off (most private pensions don't adjust) */}
        <IncomeStreamSection
          title="Pension"
          accentColor="violet"
          enabled={pensionEnabled}
          onToggle={setPensionEnabled}
          annualPreview={pensionEnabled ? pensionAnnual : null}
        >
          <MoneyInput
            label="Annual amount (today's dollars)"
            value={pensionAnnual}
            onChange={setPensionAnnual}
            hint="Combined annual pension income"
          />
          <SliderRow
            label="Start age"
            value={pensionStartAge}
            onChange={setPensionStartAge}
            min={50}
            max={75}
          />
          <ToggleRow
            label="Inflation-adjusted (COLA)"
            value={pensionCola}
            onChange={setPensionCola}
            hint="Most private pensions are NOT adjusted"
          />
        </IncomeStreamSection>
        
        {/* Other — flexible catch-all for rentals, royalties, part-time work, etc. */}
        <IncomeStreamSection
          title="Other Income"
          accentColor="cyan"
          enabled={otherEnabled}
          onToggle={setOtherEnabled}
          annualPreview={otherEnabled ? otherAnnual : null}
        >
          <MoneyInput
            label="Annual amount (today's dollars)"
            value={otherAnnual}
            onChange={setOtherAnnual}
            hint="Rental, business, royalties, part-time work, etc."
          />
          <SliderRow
            label="Start age"
            value={otherStartAge}
            onChange={setOtherStartAge}
            min={50}
            max={75}
          />
          <SliderRow
            label="End age"
            value={otherEndAge}
            onChange={setOtherEndAge}
            min={Math.max(otherStartAge, 60)}
            max={100}
          />
          <ToggleRow
            label="Inflation-adjusted"
            value={otherCola}
            onChange={setOtherCola}
            hint="Rentals/royalties usually inflate; business income varies"
          />
        </IncomeStreamSection>
        
        {/* Summary line showing total guaranteed income at retirement */}
        {(ssEnabled || pensionEnabled || otherEnabled) && (
          <p className="text-xs text-slate-400 mt-1 px-2">
            Total guaranteed income at retirement (age {retirementAge}): <span className="text-emerald-400 font-medium">{fmtFull(guaranteedAtRetirement)}/yr</span>
          </p>
        )}
        
        {/* Details reveal */}
        <button
          onClick={() => setShowDetails(!showDetails)}
          className="w-full mt-6 py-2.5 text-sm text-slate-400 border border-slate-700 rounded-lg hover:bg-slate-800 transition-colors"
        >
          {showDetails ? '▲ Hide details' : '▼ Show plan details'}
        </button>
        
        {stressCtx && projections.length > 0 && (
          <BreakingPointPanel ctx={stressCtx} projections={projections} retirementAge={retirementAge} />
        )}

        {showDetails && retirementProj && legacyProj && (
          <div className="mt-3 space-y-2 text-sm bg-slate-800/40 border border-slate-700 rounded-lg p-3">
            <div className="flex justify-between"><span className="text-slate-400">Years until retirement</span><span className="text-slate-200 tabular-nums">{yearsToRetirement}</span></div>
            <div className="flex justify-between"><span className="text-slate-400">Total contributions</span><span className="text-slate-200 tabular-nums">{fmtFull(
              contributionMode === 'percent'
                ? projections.filter(p => p.myAge < retirementAge).reduce((s, p) => s + ((p.perAccountContributions && p.perAccountContributions[1]) || 0), 0)
                : annualContribution * yearsToRetirement
            )}</span></div>
            <div className="flex justify-between"><span className="text-slate-400">Portfolio at retirement</span><span className="text-emerald-300 tabular-nums">{fmtFull(retirementProj.totalPortfolio)}</span></div>
            {spendingRange && (
              <>
                <div className="flex justify-between"><span className="text-slate-400">Leanest year (today’s $)</span><span className="text-amber-300 tabular-nums">{fmtFull(spendingRange.low.real)} at {spendingRange.low.age}</span></div>
                <div className="flex justify-between"><span className="text-slate-400">Richest year (today’s $)</span><span className="text-amber-300 tabular-nums">{fmtFull(spendingRange.high.real)} at {spendingRange.high.age}</span></div>
              </>
            )}
            {ssEnabled && ssAnnual > 0 && (
              <div className="flex justify-between"><span className="text-slate-400">Lifetime SS received</span><span className="text-sky-300 tabular-nums">{fmtFull(projections.filter(p => p.myAge >= ssClaimAge).reduce((s, p) => s + (p.socialSecurity || 0), 0))}</span></div>
            )}
            {(pensionEnabled || otherEnabled) && (
              <div className="flex justify-between"><span className="text-slate-400">Lifetime pension + other</span><span className="text-violet-300 tabular-nums">{fmtFull(projections.reduce((s, p) => s + (p.pension || 0), 0))}</span></div>
            )}
            <div className="flex justify-between"><span className="text-slate-400">Lifetime taxes paid</span><span className="text-purple-300 tabular-nums">{fmtFull(projections.filter(p => p.myAge >= retirementAge).reduce((s, p) => s + (p.totalTax || 0), 0))}</span></div>
            <div className="flex justify-between"><span className="text-slate-400">Net worth at age {legacyAge}</span><span className="text-emerald-300 tabular-nums">{fmtFull(legacyProj.totalPortfolio)}</span></div>
          </div>
        )}
        
        <p className="text-[11px] text-slate-600 mt-6 px-2 leading-relaxed text-center">
          Simplified single-filer model. The survivor-tax and Roth-conversion reports are desktop-only — both are about inputs this model doesn't collect (a spouse, and separate pre-tax/Roth balances). For those, plus multi-account, IRMAA and full tax analysis, use the desktop version. Educational tool — not financial advice.
        </p>
        {/* Escape hatch back to desktop. The ?desktop=1 query param tells index.html
            to skip its mobile redirect, so the user lands on the full desktop app
            even when on a phone. */}
        <p className="text-center mt-3 mb-2">
          <a
            href="index.html?desktop=1"
            className="text-xs text-slate-500 underline decoration-dotted underline-offset-2 hover:text-slate-300"
          >
            Switch to full desktop version →
          </a>
        </p>
      </section>
    </div>
  );
}

