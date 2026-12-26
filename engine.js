// SHARED CALC ENGINE — single source of truth for all financial logic.
// Consumed directly (via window.PlannerEngine / CommonJS) by the desktop build
// (src/desktop/*.jsx), the mobile build (retirement-planner-mobile.jsx),
// the Web Worker (worker.js), and the test suite (tests/run-tests.cjs). There is
// no longer an embedded copy in any JSX file, so edit engine logic HERE only —
// every runtime path imports this module, which makes drift impossible.
// Loadable in browser (sets window.PlannerEngine) and Node (CommonJS module.exports).
(function (root, factory) {
  const exports = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exports;
  } else {
    root.PlannerEngine = exports;
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

// React and Recharts globals are provided by index.html
// Do not add import statements - this file runs in browser via Babel transform

// ============================================
// CONSTANTS - Extracted magic numbers and repeated arrays
// ============================================
const MAX_AGE = 95;
// The oldest age any projection will model. Distinct from MAX_AGE, which is the
// DEFAULT planning age when a plan does not set one. Conflating the two capped
// an explicitly-entered life expectancy at 95, which was invisible until Monte
// Carlo began sampling lifespans: draws above 95 were silently truncated and the
// reported distribution of death ages piled up at a hard ceiling.
const MAX_MODELED_AGE = 120;
const BROKERAGE_COST_BASIS_ESTIMATE = 0.50; // Fallback default when account.costBasisPercent is not set
const MAX_ITERATIONS_FOR_TAX_CALC = 15;
const MONTE_CARLO_TAX_ESTIMATE = 0.15;
const SAVE_DEBOUNCE_MS = 500;

// ── TAX BASE YEAR ────────────────────────────────────────────────────────────
// Every federal and state tax table in this file is stated in dollars of ONE
// year: 2026. Tax functions take `yearsFromNow`, which they use to index those
// tables forward — so `yearsFromNow` means "years after BASE_TAX_YEAR", NOT
// "years after today".
//
// Those were the same number only for as long as the app ran during 2026.
// computeProjections derived its year offset from `new Date().getFullYear()`,
// so running the app in 2027 applied the raw 2026 brackets to 2027 and indexed
// every later year from the wrong base — the whole schedule silently slipped a
// year, and the error grew with every calendar year that passed. Nothing in the
// output looked wrong, which is what made it worth pinning down before building
// anything that names a specific tax year.
//
// Two clocks now run side by side inside the projection loop, and they are not
// interchangeable:
//   yearsFromNow   = year - currentYear    → spending, COLA, asset growth,
//                                            healthcare — things measured from
//                                            TODAY, in today's dollars
//   taxIndexYears  = year - BASE_TAX_YEAR  → bracket edges, standard deduction,
//                                            FICA wage base, IRMAA tiers, LTCG
//                                            thresholds — things measured from
//                                            the year the tables were published
const BASE_TAX_YEAR = 2026;

// Index a BASE_TAX_YEAR dollar amount forward. One definition replacing twelve
// open-coded copies of the same Math.pow, so a change to how tax figures index
// happens in one place.
const indexTo = (amount, yearsFromNow = 0, inflationRate = 0.03) =>
  amount * Math.pow(1 + inflationRate, yearsFromNow);

// Account type categories - used throughout for consistent classification
const PRE_TAX_TYPES = ['401k', 'traditional_ira', '457b', '403b'];
const ROTH_TYPES = ['roth_401k', 'roth_ira', 'roth_457b', 'roth_403b'];
const BROKERAGE_TYPES = ['brokerage'];
const HSA_TYPES = ['hsa'];

// Helper functions for account type checking
const isPreTaxAccount = (type) => PRE_TAX_TYPES.includes(type);
const isRothAccount = (type) => ROTH_TYPES.includes(type);
const isBrokerageAccount = (type) => BROKERAGE_TYPES.includes(type);
const isHSAAccount = (type) => HSA_TYPES.includes(type);

// 2025 brackets — IRS Rev. Proc. 2024-40 §2.01. For a return already filed.
const FEDERAL_TAX_BRACKETS_2025 = {
  single: [
    { min: 0, max: 11925, rate: 0.10 },
    { min: 11925, max: 48475, rate: 0.12 },
    { min: 48475, max: 103350, rate: 0.22 },
    { min: 103350, max: 197300, rate: 0.24 },
    { min: 197300, max: 250525, rate: 0.32 },
    { min: 250525, max: 626350, rate: 0.35 },
    { min: 626350, max: Infinity, rate: 0.37 }
  ],
  married_joint: [
    { min: 0, max: 23850, rate: 0.10 },
    { min: 23850, max: 96950, rate: 0.12 },
    { min: 96950, max: 206700, rate: 0.22 },
    { min: 206700, max: 394600, rate: 0.24 },
    { min: 394600, max: 501050, rate: 0.32 },
    { min: 501050, max: 751600, rate: 0.35 },
    { min: 751600, max: Infinity, rate: 0.37 }
  ],
  married_separate: [
    { min: 0, max: 11925, rate: 0.10 },
    { min: 11925, max: 48475, rate: 0.12 },
    { min: 48475, max: 103350, rate: 0.22 },
    { min: 103350, max: 197300, rate: 0.24 },
    { min: 197300, max: 250525, rate: 0.32 },
    { min: 250525, max: 375800, rate: 0.35 },
    { min: 375800, max: Infinity, rate: 0.37 }
  ],
  head_of_household: [
    { min: 0, max: 17000, rate: 0.10 },
    { min: 17000, max: 64850, rate: 0.12 },
    { min: 64850, max: 103350, rate: 0.22 },
    { min: 103350, max: 197300, rate: 0.24 },
    { min: 197300, max: 250500, rate: 0.32 },
    { min: 250500, max: 626350, rate: 0.35 },
    { min: 626350, max: Infinity, rate: 0.37 }
  ]
};

const FEDERAL_TAX_BRACKETS_2026 = {
  single: [
    { min: 0, max: 12400, rate: 0.10 },
    { min: 12400, max: 50400, rate: 0.12 },
    { min: 50400, max: 105700, rate: 0.22 },
    { min: 105700, max: 201775, rate: 0.24 },
    { min: 201775, max: 256225, rate: 0.32 },
    { min: 256225, max: 640600, rate: 0.35 },
    { min: 640600, max: Infinity, rate: 0.37 }
  ],
  married_joint: [
    { min: 0, max: 24800, rate: 0.10 },
    { min: 24800, max: 100800, rate: 0.12 },
    { min: 100800, max: 211400, rate: 0.22 },
    { min: 211400, max: 403550, rate: 0.24 },
    { min: 403550, max: 512450, rate: 0.32 },
    { min: 512450, max: 768700, rate: 0.35 },
    { min: 768700, max: Infinity, rate: 0.37 }
  ],
  married_separate: [
    { min: 0, max: 12400, rate: 0.10 },
    { min: 12400, max: 50400, rate: 0.12 },
    { min: 50400, max: 105700, rate: 0.22 },
    { min: 105700, max: 201775, rate: 0.24 },
    { min: 201775, max: 256225, rate: 0.32 },
    { min: 256225, max: 384350, rate: 0.35 },
    { min: 384350, max: Infinity, rate: 0.37 }
  ],
  head_of_household: [
    { min: 0, max: 17700, rate: 0.10 },
    { min: 17700, max: 67450, rate: 0.12 },
    { min: 67450, max: 105700, rate: 0.22 },
    { min: 105700, max: 201775, rate: 0.24 },
    { min: 201775, max: 256225, rate: 0.32 },
    { min: 256225, max: 640600, rate: 0.35 },
    { min: 640600, max: Infinity, rate: 0.37 }
  ]
};

// 2027 brackets — IRS Rev. Proc. 2026-35 (IR-2026-133, November 5, 2026).
// Used for 2027 exactly; see PUBLISHED_FIGURES for how later years grow.
const FEDERAL_TAX_BRACKETS_2027 = {
  single: [
    { min: 0, max: 12800, rate: 0.10 },
    { min: 12800, max: 52025, rate: 0.12 },
    { min: 52025, max: 109125, rate: 0.22 },
    { min: 109125, max: 208325, rate: 0.24 },
    { min: 208325, max: 264550, rate: 0.32 },
    { min: 264550, max: 661375, rate: 0.35 },
    { min: 661375, max: Infinity, rate: 0.37 }
  ],
  married_joint: [
    { min: 0, max: 25600, rate: 0.10 },
    { min: 25600, max: 104050, rate: 0.12 },
    { min: 104050, max: 218250, rate: 0.22 },
    { min: 218250, max: 416650, rate: 0.24 },
    { min: 416650, max: 529100, rate: 0.32 },
    { min: 529100, max: 793650, rate: 0.35 },
    { min: 793650, max: Infinity, rate: 0.37 }
  ],
  married_separate: [
    { min: 0, max: 12800, rate: 0.10 },
    { min: 12800, max: 52025, rate: 0.12 },
    { min: 52025, max: 109125, rate: 0.22 },
    { min: 109125, max: 208325, rate: 0.24 },
    { min: 208325, max: 264550, rate: 0.32 },
    { min: 264550, max: 396825, rate: 0.35 },
    { min: 396825, max: Infinity, rate: 0.37 }
  ],
  head_of_household: [
    { min: 0, max: 18250, rate: 0.10 },
    { min: 18250, max: 69650, rate: 0.12 },
    { min: 69650, max: 109125, rate: 0.22 },
    { min: 109125, max: 208325, rate: 0.24 },
    { min: 208325, max: 264550, rate: 0.32 },
    { min: 264550, max: 661375, rate: 0.35 },
    { min: 661375, max: Infinity, rate: 0.37 }
  ]
};

// Map UI bracket labels to FEDERAL_TAX_BRACKETS_2026 indices.
// Used by Roth conversion bracket-fill mode. An unrecognized label resolves
// to undefined and the caller skips the conversion that year, rather than
// silently mis-bracketing (the pre-fix default was index 2 = '22%').
const RATE_TO_BRACKET_IDX = {
  '10%': 0, '12%': 1, '22%': 2, '24%': 3, '32%': 4, '35%': 5, '37%': 6,
};

// 2026 Standard Deductions — Source: IRS Revenue Procedure 2025-32
// 2025, as raised by the 2025 tax law — Rev. Proc. 2025-32 §3.
const STANDARD_DEDUCTION_2025 = { single: 15750, married_joint: 31500, married_separate: 15750, head_of_household: 23625 };
const ADDITIONAL_STD_DEDUCTION_65_2025 = { single: 2000, head_of_household: 2000, married_joint: 1600, married_separate: 1600 };
const STANDARD_DEDUCTION_2026 = {
  single: 16100,
  married_joint: 32200,
  married_separate: 16100,
  head_of_household: 24150
};

// 2027 — IRS Rev. Proc. 2026-35.
const STANDARD_DEDUCTION_2027 = {
  single: 16600,
  married_joint: 33200,
  married_separate: 16600,
  head_of_household: 24925
};

// ── AGE-65 FEDERAL DEDUCTIONS ────────────────────────────────────────────────
// Two separate provisions, with different rules. Both matter enormously for a
// retirement projection, where most years are lived at 65+.

// 1. IRC §63(f) additional standard deduction, PER qualifying person age 65+.
//    Permanent and inflation-indexed (like the base standard deduction).
//    2026 amounts per Rev. Proc. 2025-32. (The identical amount for blindness is
//    not modeled — the engine has no disability input.)
const ADDITIONAL_STD_DEDUCTION_65_2026 = {
  single: 2050,
  head_of_household: 2050,
  married_joint: 1650,
  married_separate: 1650
};
// 2027 — IRS Rev. Proc. 2026-35.
const ADDITIONAL_STD_DEDUCTION_65_2027 = {
  single: 2100,
  head_of_household: 2100,
  married_joint: 1700,
  married_separate: 1700
};

// 2. The OBBBA "senior deduction" (P.L. 119-21 §70103): $6,000 per person 65+,
//    available on top of the standard deduction. Two properties the §63(f)
//    amount does not share:
//      • It is STATUTORY, not inflation-indexed.
//      • It applies to tax years 2025–2028 ONLY, then sunsets. The engine models
//        the sunset — treating it as permanent would overstate the deduction for
//        every year of a 30-year projection. If Congress extends it, bump
//        SENIOR_DEDUCTION_LAST_YEAR.
//    It phases out at 6% of MAGI above the threshold, applied to each person's
//    $6,000, so it is fully gone at $175,000 (single) / $250,000 (joint).
const SENIOR_DEDUCTION_AMOUNT = 6000;
const SENIOR_DEDUCTION_FIRST_YEAR = 2025;
const SENIOR_DEDUCTION_LAST_YEAR = 2028;
const SENIOR_DEDUCTION_PHASEOUT_RATE = 0.06;
const SENIOR_DEDUCTION_PHASEOUT_START = {
  single: 75000,
  head_of_household: 75000,
  married_separate: 75000,
  married_joint: 150000
};

// ── §72(t) EARLY WITHDRAWAL PENALTY ──────────────────────────────────────────
// A 10% additional federal tax on distributions from pre-tax retirement accounts
// taken before age 59½. This is the single biggest tax fact for anyone retiring
// early, and it changes the arithmetic of a bridge-year plan materially.
//
// Modeled exceptions:
//   • Governmental 457(b) plans are exempt at any age (statutory).
//   • "Rule of 55": distributions from the 401(k)/403(b) of the employer you
//     separated from, in or after the year you turn 55, are exempt. The engine
//     treats reaching myRetirementAge as separation from service. It does NOT
//     apply to IRAs — and the account TYPE is the signal: money rolled to an IRA
//     should be entered as traditional_ira, which correctly loses the exception.
//   • 72(t) SEPP (substantially equal periodic payments), via pi.sepp72tEnabled.
//
// NOT modeled (each requires inputs the planner doesn't collect): disability,
// death, unreimbursed medical above 7.5% of AGI, health insurance while
// unemployed, first-home ($10k) and higher-education IRA exceptions, birth or
// adoption ($5k), qualified disaster and public-safety-employee rules.
// The Roth 5-year CONVERSION clock IS modeled — see the Roth layers block
// below: each conversion is a dated tranche, and a draw that reaches one under
// five tax years old while the owner is under 59½ carries this penalty.
// State-level early-distribution penalties (e.g. California's extra 2.5%) are
// not modeled either; this is federal only.
const EARLY_WITHDRAWAL_PENALTY_RATE = 0.10;
const EARLY_WITHDRAWAL_AGE = 59.5;
const RULE_OF_55_AGE = 55;
// Account types never subject to the additional tax (governmental 457(b)).
const PENALTY_EXEMPT_TYPES = new Set(['457b']);
// Types the rule-of-55 separation exception can reach (employer plans, not IRAs).
const RULE_OF_55_TYPES = new Set(['401k', '403b']);

// Fraction of a projection year's pre-tax draw that is subject to the penalty.
// Ages are integers, but the threshold falls mid-year: someone who is 59 for the
// whole projection year crosses 59½ partway through it, so on average half that
// year's distributions are early. Returns 1 below 59, 0.5 at 59, 0 from 60.
const earlyWithdrawalPenaltyFraction = (ownerAge) => {
  if (ownerAge >= EARLY_WITHDRAWAL_AGE + 0.5) return 0;   // 60+
  if (ownerAge >= EARLY_WITHDRAWAL_AGE - 0.5) return 0.5; // the year spanning 59½
  return 1;
};

// Penalized share of a distribution from `account` by an owner aged `ownerAge`.
// ownerRetirementAge drives the rule-of-55 test; sepp72t exempts everything.
// ── ROTH LAYERS: THE 5-YEAR CONVERSION CLOCK ─────────────────────────────────
// IRC §408A(d)(3)(F) and (d)(4). A Roth is not one pot; a distribution comes
// out in a fixed order — regular contributions first, then conversions oldest
// first, then earnings — and each conversion carries its own clock: converted
// dollars drawn within five tax years of the conversion, by an owner under 59½,
// owe the 10% additional tax (the income tax was paid at conversion). After
// 59½ the clock is irrelevant. Earnings drawn before 59½ are ordinary income
// AND penalised; after 59½ they are tax-free once the account itself is five
// years old.
//
// This is THE rule for a Roth ladder — retire at 55, convert each year, live on
// the conversions from 60 — and it was the one thing this planner did not
// model while making conversions central to everything else. A plan that
// draws on a two-year-old conversion at 57 was reported as penalty-free.
//
// The entered opening balance is treated as seasoned basis. Its composition is
// unknowable from a balance, and contributions come out first anyway, so the
// only case this understates is an account opened within five years that is
// drawn on for earnings before 59½ — stated here rather than guessed at. Only
// conversions the PLAN makes get a clock, which is exactly the case that
// matters.
const ROTH_CONVERSION_SEASONING_YEARS = 5;
const ROTH_ACCOUNT_SEASONING_YEARS = 5;

const rothLayersFor = (accts) => {
  const layers = {};
  (accts || []).forEach(a => {
    if (isRothAccount(a.type)) {
      layers[a.id] = { basis: Math.max(0, a.balance || 0), tranches: [], opened: null };
    }
  });
  return layers;
};

// Draw `amount` from a layer in statutory order. `commit` false previews for
// the solver without mutating. Returns the slices and what they cost.
const rothDrawFromLayers = (layer, amount, ownerAge, year, commit = true) => {
  const out = { basis: 0, seasonedConv: 0, unseasonedConv: 0, earnings: 0, penalized: 0, taxable: 0 };
  if (!layer || !(amount > 0)) return out;
  const fraction = earlyWithdrawalPenaltyFraction(ownerAge);   // 0 at 59½+, ½ in the straddle year
  let need = amount;
  // 1. contributions — always free
  const b = Math.min(layer.basis, need);
  out.basis = b; need -= b;
  if (commit) layer.basis -= b;
  // 2. conversions, oldest first
  const tranches = commit ? layer.tranches : layer.tranches.map(t => ({ ...t }));
  for (const t of tranches) {
    if (need <= 0) break;
    const w = Math.min(t.remaining, need);
    if (w <= 0) continue;
    const seasoned = (year - t.year) >= ROTH_CONVERSION_SEASONING_YEARS || fraction === 0;
    if (seasoned) out.seasonedConv += w;
    else { out.unseasonedConv += w; out.penalized += w * fraction; }
    t.remaining -= w; need -= w;
  }
  if (commit) layer.tranches = layer.tranches.filter(t => t.remaining > 0.005);
  // 3. earnings — whatever is left
  if (need > 0) {
    out.earnings = need;
    const accountSeasoned = layer.opened === null || (year - layer.opened) >= ROTH_ACCOUNT_SEASONING_YEARS;
    if (fraction > 0 || !accountSeasoned) {
      out.taxable += need;
      out.penalized += need * fraction;
    }
  }
  return out;
};

// Converted dollars still inside their five-year clock AND still costly to
// reach — what a reader would want to know before counting the Roth as
// spendable. Past 59½ the clock is a fact with no consequence, so nothing is
// reported as locked.
const rothUnseasonedTotal = (layer, year, ownerAge = 0) => {
  if (earlyWithdrawalPenaltyFraction(ownerAge) === 0) return 0;
  return (layer ? layer.tranches : []).reduce((t, x) =>
    t + ((year - x.year) < ROTH_CONVERSION_SEASONING_YEARS ? x.remaining : 0), 0);
};

const earlyWithdrawalPenaltyShare = (account, ownerAge, ownerRetirementAge, sepp72t) => {
  if (!isPreTaxAccount(account.type)) return 0;         // Roth/HSA/brokerage: not §72(t)
  if (sepp72t) return 0;
  if (PENALTY_EXEMPT_TYPES.has(account.type)) return 0;
  const fraction = earlyWithdrawalPenaltyFraction(ownerAge);
  if (fraction === 0) return 0;
  // Rule of 55: separated from service in or after the year you turn 55, and the
  // money is still in that employer's plan.
  if (RULE_OF_55_TYPES.has(account.type)
      && ownerRetirementAge >= RULE_OF_55_AGE
      && ownerAge >= ownerRetirementAge) return 0;
  return fraction;
};

const seniorDeduction = (age65Count, taxYear, magi, filingStatus) => {
  if (!age65Count || !taxYear) return 0;
  if (taxYear < SENIOR_DEDUCTION_FIRST_YEAR || taxYear > SENIOR_DEDUCTION_LAST_YEAR) return 0;
  const threshold = SENIOR_DEDUCTION_PHASEOUT_START[filingStatus] ?? SENIOR_DEDUCTION_PHASEOUT_START.single;
  const excess = Math.max(0, (magi || 0) - threshold);
  const perPerson = Math.max(0, SENIOR_DEDUCTION_AMOUNT - SENIOR_DEDUCTION_PHASEOUT_RATE * excess);
  return age65Count * perPerson;
};

// Total federal deduction against ordinary income for a projection year:
// standard deduction + the §63(f) 65+ amount (both indexed) + the OBBBA senior
// deduction (statutory, MAGI-phased, 2025-2028).
//   opts.age65Count — people 65+ in the tax household (clamped to the filing
//                     status: 2 for MFJ, 1 otherwise)
//   opts.taxYear    — calendar tax year, needed for the senior-deduction sunset
//   opts.magi       — MAGI driving the senior-deduction phaseout
// Callers that pass no opts get exactly the old behavior (plain standard
// deduction), so every existing call site is unaffected until it opts in.
const getFederalDeduction = (filingStatus, yearsFromNow = 0, inflationRate = 0.03, opts = {}) => {
  const sd = publishedFor('stdDeduction', yearsFromNow, inflationRate);
  const a65 = publishedFor('age65Deduction', yearsFromNow, inflationRate);
  const maxAge65 = filingStatus === 'married_joint' ? 2 : 1;
  const age65Count = Math.min(Math.max(0, opts.age65Count || 0), maxAge65);
  const base = (sd.table[filingStatus] || sd.table.married_joint) * sd.factor;
  const per65 = (a65.table[filingStatus] || a65.table.married_joint) * a65.factor;
  const indexed = base + age65Count * per65;
  return indexed + seniorDeduction(age65Count, opts.taxYear, opts.magi, filingStatus);
};

// Flat / top-rate fallback table. Used by calculateStateTax for any state NOT in
// STATE_TAX_CONFIG (i.e. the genuinely flat-tax states). Progressive states are
// handled by the config-driven engine below and ignore these values.
// Rates are 2026. Several flat states enacted rate cuts effective 1/1/2026:
//   GA 5.49→4.99, KY 4.0→3.5, IN 3.15→2.95, MS 5.0→4.0, NC 4.75→3.99,
//   UT 4.65→4.45, and OH dropped its top progressive bracket to a flat 2.75%.
//   ID cut 5.695→5.3% from 2025 (HB 40); IA went flat at 3.8% from 2025 (SF 2442).
//   IA, GA, MI, CO, KY and LA are flat too, but each has a retirement exclusion
//   large enough to matter, so they run through STATE_TAX_CONFIG; their values
//   here only feed the dropdowns.
//   (OH technically exempts the first ~$26,050; approximated here via the
//   standard-deduction subtraction in the flat path).
const STATE_TAX_RATES = {
  'None': 0, 'Alabama': 0.05, 'Alaska': 0, 'Arizona': 0.025, 'Arkansas': 0.044,
  'California': 0.093, 'Colorado': 0.044, 'Connecticut': 0.0699, 'Delaware': 0.066,
  'Florida': 0, 'Georgia': 0.0499, 'Hawaii': 0.11, 'Idaho': 0.053, 'Illinois': 0.0495,
  'Indiana': 0.0295, 'Iowa': 0.038, 'Kansas': 0.057, 'Kentucky': 0.035, 'Louisiana': 0.03,
  'Maine': 0.0715, 'Maryland': 0.0575, 'Massachusetts': 0.05, 'Michigan': 0.0425,
  'Minnesota': 0.0985, 'Mississippi': 0.04, 'Missouri': 0.048, 'Montana': 0.059,
  'Nebraska': 0.0584, 'Nevada': 0, 'New Hampshire': 0, 'New Jersey': 0.1075,
  'New Mexico': 0.059, 'New York': 0.109, 'North Carolina': 0.0399, 'North Dakota': 0.025,
  'Ohio': 0.0275, 'Oklahoma': 0.0475, 'Oregon': 0.099, 'Pennsylvania': 0.0307,
  'Rhode Island': 0.0599, 'South Carolina': 0.064, 'South Dakota': 0, 'Tennessee': 0,
  'Texas': 0, 'Utah': 0.0445, 'Vermont': 0.0875, 'Virginia': 0.0575, 'Washington': 0,
  'West Virginia': 0.055, 'Wisconsin': 0.0765, 'Wyoming': 0,
  // DC routes through STATE_TAX_CONFIG (progressive); this flat value is only a
  // never-hit fallback, but it must exist so DC appears in the UI dropdowns.
  'District of Columbia': 0.1075
};

// States that exempt defined-benefit pension income from state income tax.
// Note: This covers pension/annuity income only — 401(k)/IRA distributions are generally
// still subject to state tax in most of these states (rules vary by state and plan type).
// States with no income tax are included since all income is inherently exempt.
const STATES_EXEMPT_RETIREMENT_INCOME = new Set([
  'Alabama',        // Exempt: pension/defined-benefit income (401k/IRA distributions ARE taxed)
  'Alaska',         // No state income tax
  'Florida',        // No state income tax
  'Hawaii',         // Exempt: employer pension contributions (most distributions)
  'Illinois',       // Exempt: all qualified retirement plan distributions
  'Mississippi',    // Exempt: all qualified retirement plan distributions
  'Nevada',         // No state income tax
  'New Hampshire',  // No state income tax (interest/dividends only until 2025, fully repealed)
  'Pennsylvania',   // Exempt: all retirement income for retirees
  'South Dakota',   // No state income tax
  'Tennessee',      // No state income tax
  'Texas',          // No state income tax
  'Washington',     // No state income tax
  'Wyoming'         // No state income tax
]);

// States that exempt ALL qualified retirement-plan distributions (pension + 401k/403b/IRA
// withdrawals + Roth distributions), not just defined-benefit pensions. The above set already
// exempts whatever amount is passed as `retirementIncome` to calculateStateTax (which from
// the projection engine is just `totalPension`). For the states below we ALSO exempt the
// taxable portion of pre-tax retirement withdrawals + RMDs via the extraParams field
// `qualifiedRetirementWithdrawals` (B9).
const STATES_EXEMPT_ALL_RETIREMENT_DISTRIBUTIONS = new Set([
  'Illinois',
  'Mississippi',
  'Pennsylvania',
]);

// ── ALABAMA STATE TAX ENGINE ─────────────────────────────────────────────────
// Alabama uses progressive brackets (2% / 4% / 5%) with its own standard deduction,
// federal income tax deductibility, Social Security exemption, government pension
// exemption, and a retirement income exclusion for those age 65+.
// Source: Alabama Department of Revenue, Code of Alabama §40-18-15, §40-18-19.
//
// Key Alabama-specific rules implemented here:
//   1. Progressive brackets: 2% on first $500 (S) / $1,000 (MFJ), 
//      4% on next $2,500 (S) / $5,000 (MFJ), 5% on the remainder.
//   2. Alabama standard deduction uses a sliding scale on Alabama AGI (before
//      the federal tax deduction), in $500 steps above $25,999:
//      MFJ $8,500 → $5,000, Single $3,000 → $2,500, HoH $5,200 → $2,500;
//      MFS $4,250 → $2,500 in $250 steps above $12,999. (These maximums plus the
//      personal exemption are the 2025 Form 40 filing thresholds: $11,500 /
//      $4,500 / $8,200 / $5,750.)
//   3. Personal exemption: $1,500 (S) / $3,000 (MFJ) — NOT inflation-adjusted.
//   4. Federal income tax paid is deductible from Alabama taxable income — the
//      only state that still allows it in full (Missouri and Oregon allow a
//      capped amount; Iowa and Louisiana repealed theirs). It creates a circular
//      dependency resolved by iteration.
//   5. Social Security income is fully exempt from Alabama state tax.
//   6. Government/military pensions (including FERS/CSRS/military) are exempt.
//   7. Over-65 retirement income exclusion: up to $6,000/year excluded.
//   8. No local income taxes in Alabama (Jefferson County occupational tax is
//      employer-withheld and not modeled here).

const ALABAMA_TAX_BRACKETS = {
  single: [
    { min: 0, max: 500, rate: 0.02 },
    { min: 500, max: 3000, rate: 0.04 },
    { min: 3000, max: Infinity, rate: 0.05 }
  ],
  married_joint: [
    { min: 0, max: 1000, rate: 0.02 },
    { min: 1000, max: 6000, rate: 0.04 },
    { min: 6000, max: Infinity, rate: 0.05 }
  ],
  married_separate: [
    { min: 0, max: 500, rate: 0.02 },
    { min: 500, max: 3000, rate: 0.04 },
    { min: 3000, max: Infinity, rate: 0.05 }
  ],
  head_of_household: [
    { min: 0, max: 500, rate: 0.02 },
    { min: 500, max: 3000, rate: 0.04 },
    { min: 3000, max: Infinity, rate: 0.05 }
  ]
};

// Alabama standard deduction: Code of Alabama §40-18-15(b), as the 2025 Form 40
// chart applies it. Full amount up to $25,999 of Alabama AGI ($12,999 married
// separate), then reduced for each $500 ($250) band above, never below the floor.
// Every status reaches its floor after 20 bands, about $36,000 of AGI.
// The chart reads Alabama AGI, BEFORE the federal income tax deduction: the
// progressive engine passes that as extra.stateAGI (the first argument is the
// running figure after it, kept for callers that have nothing else).
const ALABAMA_STD_DEDUCTION = {
  married_joint:     { max: 8500, floor: 5000, step: 175, over: 25999, band: 500 },
  single:            { max: 3000, floor: 2500, step: 25,  over: 25999, band: 500 },
  head_of_household: { max: 5200, floor: 2500, step: 135, over: 25999, band: 500 },
  married_separate:  { max: 4250, floor: 2500, step: 88,  over: 12999, band: 250 },
};
const getAlabamaStandardDeduction = (agi, filingStatus, _inf, extra = {}) => {
  const t = ALABAMA_STD_DEDUCTION[filingStatus] || ALABAMA_STD_DEDUCTION.single;
  const base = Number.isFinite(extra && extra.stateAGI) ? extra.stateAGI : agi;
  if (base <= t.over) return t.max;
  const bands = Math.floor((base - t.over - 1) / t.band) + 1;
  return Math.max(t.floor, t.max - bands * t.step);
};

// Alabama personal exemption (NOT inflation-adjusted)
const ALABAMA_PERSONAL_EXEMPTION = {
  single: 1500,
  married_joint: 3000,
  married_separate: 1500,
  head_of_household: 3000
};

// Dependent exemption: $1,000 per dependent (we don't model dependents, so 0 for retirees)
// Over-65 retirement income exclusion
const ALABAMA_OVER_65_RETIREMENT_EXCLUSION = 6000; // Per person

// ── GENERIC PROGRESSIVE STATE TAX ENGINE ─────────────────────────────────────
// Config-driven replacement for per-state tax functions. Each progressive state
// (and DC) is described by an entry in STATE_TAX_CONFIG; calculateStateTaxProgressive
// applies the brackets + deductions + exemptions/credits + exclusions generically.
// Flat-tax states are NOT in the config — they keep the simple flat-rate path in
// calculateStateTax. Alabama is migrated here as the reference implementation.
//
// All dollar figures in the config are 2026 values. When `inflationIndexed` is
// true, brackets / standard deduction / exemptions are scaled forward by
// (1+inflationRate)^yearsFromNow, mirroring how the federal engine indexes.
//
// SCOPE NOTES:
//  - Local/municipal income taxes (NYC & Yonkers, MD county, OR Portland metro,
//    etc.) are intentionally NOT modeled — the app only knows the state. State
//    liability only.
//  - Social Security taxation is binary via STATES_THAT_TAX_SS (no per-state
//    income phaseouts modeled).

// Resolve a state's standard deduction for the given (post-exclusion, post-
// federal-deduction) AGI. Modes:
//   'fixed'            — flat per-status amount (inflation-indexed if `inf` ≠ 1)
//   'sliding'          — custom fn(agi, filingStatus, inf) (e.g. Alabama, ME, WI)
//   'percent'          — `rate` × AGI, clamped to [min, max] per status
//   'federal_taxable'  — state starts from federal taxable income: subtract the
//                        federal standard deduction (MT, ND, SC)
//   'federal_plus'     — federal standard deduction + a per-state `offset` (MO 2026: +$4,000)
//   'federal_agi'      — state starts from federal AGI: no state std deduction here (VT, WV)
//   'none'             — no standard deduction (CT, NJ)
const resolveStateStdDeduction = (cfg, agi, filingStatus, inf, extra = {}) => {
  if (!cfg || cfg.mode === 'none') return 0;
  if (cfg.mode === 'sliding') return cfg.fn(agi, filingStatus, inf, extra);
  if (cfg.mode === 'percent') {
    const amt = agi * cfg.rate;
    const lo = (cfg.min && (cfg.min[filingStatus] ?? cfg.min.single) || 0) * inf;
    const hi = (cfg.max && (cfg.max[filingStatus] ?? cfg.max.single)) ;
    const hiScaled = (hi === undefined || hi === Infinity) ? Infinity : hi * inf;
    return Math.min(Math.max(amt, lo), hiScaled);
  }
  if (cfg.mode === 'federal_taxable' || cfg.mode === 'federal_plus') {
    const offset = cfg.mode === 'federal_plus' ? (cfg.offset || 0) * inf : 0;
    if (Number.isFinite(extra.yearsFromNow)) {
      const sd = publishedFor('stdDeduction', extra.yearsFromNow, extra.inflationRate ?? 0.03);
      return (sd.table[filingStatus] || sd.table.single) * sd.factor + offset;
    }
    return (STANDARD_DEDUCTION_2026[filingStatus] || STANDARD_DEDUCTION_2026.single) * inf + offset;
  }
  if (cfg.mode === 'federal_agi') return 0;
  // 'fixed' (default)
  return (cfg[filingStatus] ?? cfg.single ?? 0) * inf;
};

// Apply contiguous progressive brackets (each {min, max, rate}) to a taxable
// amount. Bracket edges scale by `inf` so a 2026 schedule indexes forward.
const applyStateBrackets = (taxableIncome, brackets, inf) => {
  let tax = 0;
  let remaining = taxableIncome;
  for (const bracket of brackets) {
    if (remaining <= 0) break;
    const lo = bracket.min * inf;
    const hi = bracket.max === Infinity ? Infinity : bracket.max * inf;
    const width = hi - lo;
    const amt = Math.min(remaining, width);
    tax += amt * bracket.rate;
    remaining -= amt;
  }
  return tax;
};

// ── NEW YORK helpers ─────────────────────────────────────────────────────────
// NY benefit recapture (IT-201 Tax Computation Worksheets). When NY AGI exceeds
// $107,650 the benefit of the lower brackets is recaptured, phasing the liability
// toward the taxpayer's top marginal rate over a $50,000 AGI band. Above the band
// the entire taxable income is effectively taxed at the top applicable rate —
// NY's "high earners pay their top rate on all income" rule.
// NOTE: this models the dominant first recapture band faithfully; the exact
// multi-band worksheet constants for >$1M income are approximated. The $107,650
// entry threshold is statutory (same for all filing statuses) and NOT indexed.
// Verify against the 2026 IT-201 instructions: https://www.tax.ny.gov/pdf/current_forms/it/it201i.pdf
const NY_RECAPTURE_THRESHOLD = 107650;
const nyBenefitRecapture = (tax, taxableIncome, agi, filingStatus, inf, brackets) => {
  if (agi <= NY_RECAPTURE_THRESHOLD) return tax;
  // Top marginal rate the taxpayer reaches at this taxable income.
  let topRate = brackets[0].rate;
  for (const b of brackets) { if (taxableIncome > b.min) topRate = b.rate; }
  const flatTax = topRate * taxableIncome;          // tax if ALL income at top rate
  const benefit = Math.max(0, flatTax - tax);       // dollar benefit of lower brackets
  const fraction = Math.min(Math.max(agi - NY_RECAPTURE_THRESHOLD, 0), 50000) / 50000;
  return tax + benefit * fraction;
};
// NY retirement exclusion: up to $20,000 of pension/annuity/IRA income per
// recipient age 59½+ (Tax Law §612(c)(3-a)). Government pensions are separately
// fully exempt, but the engine cannot distinguish govt vs private pensions, so we
// apply the conservative $20k private exclusion to combined retirement income.
const nyRetirementExclusion = ({ retirementIncome, qualifiedWithdrawals, filingStatus, primaryAge, spouseAge }) => {
  const base = (retirementIncome || 0) + (qualifiedWithdrawals || 0);
  let cap = 0;
  if (primaryAge >= 59.5) cap += 20000;
  if (filingStatus === 'married_joint' && spouseAge >= 59.5) cap += 20000;
  return Math.min(base, cap);
};

// ── NEW JERSEY helpers ───────────────────────────────────────────────────────
// NJ pension/retirement income exclusion (age 62+). Full exclusion when NJ gross
// income (which excludes Social Security) ≤ $100k; 50% in $100k–$125k; 25% in
// $125k–$150k; nothing above $150k (hard cliff). Max excludable amount by status.
// Also adds NJ's additional $1,000 personal exemption for filers age 65+.
// Source: https://www.nj.gov/treasury/taxation/njit7.shtml
const njRetirementExclusion = ({ grossIncome, retirementIncome, qualifiedWithdrawals, taxableSS, filingStatus, primaryAge, spouseAge }) => {
  const njGross = Math.max(0, (grossIncome || 0) - (taxableSS || 0));
  const ageEligible = primaryAge >= 62 || (filingStatus === 'married_joint' && spouseAge >= 62);
  let exclusion = 0;
  if (ageEligible && njGross <= 150000) {
    const maxByStatus = filingStatus === 'married_joint' ? 100000
      : filingStatus === 'married_separate' ? 50000
      : 75000; // single / head_of_household
    let pct = njGross <= 100000 ? 1.0 : njGross <= 125000 ? 0.5 : 0.25;
    const retBase = (retirementIncome || 0) + (qualifiedWithdrawals || 0);
    exclusion = Math.min(retBase, maxByStatus * pct);
  }
  // Additional $1,000 personal exemption per filer age 65+ (taken as a deduction).
  if (primaryAge >= 65) exclusion += 1000;
  if (filingStatus === 'married_joint' && spouseAge >= 65) exclusion += 1000;
  return exclusion;
};

// ── OREGON helper ────────────────────────────────────────────────────────────
// Oregon lets you subtract federal income tax paid, but the subtraction is
// CAPPED ($8,500 base; $4,250 MFS — 2025, inflation-indexed) and PHASES OUT to
// $0 over a federal-AGI band (single $125k→$145k; MFJ/HOH $250k→$290k; MFS
// halved). OR's published table is stepped; we model a linear taper, which is a
// faithful approximation (a few dollars at any AGI). Amounts confirmed for 2025
// against Oregon DOR (OR-40 instructions, Pub OR-17): $8,500 / $4,250 MFS, phase-
// out $125k–$145k single and $250k–$290k MFJ.
// Source: https://www.oregon.gov/dor/programs/individuals/pages/pit.aspx
const OR_FED_SUBTRACTION = {
  single:            { cap: 8500, phaseStart: 125000, phaseEnd: 145000 },
  married_separate:  { cap: 4250, phaseStart: 62500,  phaseEnd: 72500 },
  married_joint:     { cap: 8500, phaseStart: 250000, phaseEnd: 290000 },
  head_of_household: { cap: 8500, phaseStart: 250000, phaseEnd: 290000 },
};
const orFederalSubtraction = (fed, agi, filingStatus, inf) => {
  const p = OR_FED_SUBTRACTION[filingStatus] || OR_FED_SUBTRACTION.single;
  const cap = p.cap * inf;
  const start = p.phaseStart * inf;
  const end = p.phaseEnd * inf;
  let fraction = 1;
  if (agi >= end) fraction = 0;
  else if (agi > start) fraction = (end - agi) / (end - start);
  return Math.min(fed, cap) * fraction;
};

// ── MISSOURI ── public-pension exclusion (an `exclusionFn`). MO exempts public
// (federal/state/local govt) pension income up to a per-taxpayer cap that is
// REDUCED dollar-for-dollar by taxable Social Security received. We model the cap
// against the supplied retirementIncome (pension component) and reduce it by
// taxableSS. MFJ doubles the cap. The cap is the maximum SS benefit: MO DOR gives
// $47,633 for 2025; 2026 is not yet published, and $49,824 (SSA's 2026 maximum
// at full retirement age) is likely ~1% high — under $30 of tax at the margin.
// Private-pension exclusion: confirmed at $6,000/taxpayer, reduced dollar for
// dollar above $25,000 of MO AGI (single) — gone entirely by ~$31,000, so it
// only reaches very low incomes. Deliberately omitted; not a pending check.
// Source: https://dor.mo.gov/  (MO §143.124)
const MO_PUBLIC_PENSION_CAP = 49824;
const moPublicPensionExclusion = ({ retirementIncome, taxableSS, filingStatus, inf }) => {
  const taxpayers = filingStatus === 'married_joint' ? 2 : 1;
  const cap = Math.max(0, MO_PUBLIC_PENSION_CAP * taxpayers * inf - (taxableSS || 0));
  return Math.min(retirementIncome || 0, cap);
};

// ── CONNECTICUT ── personal exemption (phased) + pension/annuity & IRA exclusion
// (phased), bundled as one `exclusionFn` subtracted before brackets. CT has NO
// standard deduction. Personal exemption: full below phaseStart, reduced $1,000
// per $1,000 of CT-AGI over the start, to zero. Pension/IRA exclusion: 100% of
// retirement income below the lower threshold, tapering linearly to 0% at the
// upper threshold. CT exempts pension and annuity income in full below $75,000
// (single / MFS / HOH) and $100,000 (MFJ) of AGI, and IRA distributions on the
// same thresholds — 75% for 2025, 100% from 2026 (CT General Assembly OLR report
// 2025-R-0152). The IRA half was never applied: the function excluded only
// `retirementIncome` (pensions) and ignored `qualifiedWithdrawals`, so every CT
// retiree drawing from an IRA or 401(k) paid state tax on it — ~$3,000/yr on a
// $60,000 draw. Both are excluded now.
// STILL TO VERIFY: the upper end of the phase-out (penHi) and the personal-
// exemption constants; the lower thresholds are confirmed.
// Source: https://portal.ct.gov/drs
const CT_PARAMS = {
  single:            { exBase: 15000, exStart: 30000, penLo: 75000,  penHi: 100000 },
  married_separate:  { exBase: 12000, exStart: 24000, penLo: 75000,  penHi: 100000 },
  married_joint:     { exBase: 24000, exStart: 48000, penLo: 100000, penHi: 150000 },
  head_of_household: { exBase: 19000, exStart: 38000, penLo: 75000,  penHi: 100000 },
};
const ctExclusions = ({ retirementIncome, qualifiedWithdrawals, filingStatus, inf, agi }) => {
  const p = CT_PARAMS[filingStatus] || CT_PARAMS.single;
  // Personal exemption phaseout: $1,000 reduction per $1,000 over start.
  const exStart = p.exStart * inf;
  let exemption = p.exBase * inf;
  if (agi > exStart) {
    const steps = Math.ceil((agi - exStart) / (1000 * inf));
    exemption = Math.max(0, exemption - steps * 1000 * inf);
  }
  // Pension/IRA exclusion: 100% below penLo, linear taper to 0% at penHi.
  const penLo = p.penLo * inf;
  const penHi = p.penHi * inf;
  let penFraction = 1;
  if (agi >= penHi) penFraction = 0;
  else if (agi > penLo) penFraction = (penHi - agi) / (penHi - penLo);
  const pensionExcl = ((retirementIncome || 0) + (qualifiedWithdrawals || 0)) * penFraction;
  return exemption + pensionExcl;
};

// CT benefit-recapture (Table D): high earners lose the benefit of the lower
// brackets, flattening toward the top marginal rate. Modeled like NY — once AGI
// exceeds a threshold, add back the bracket savings over a phase band so the
// effective rate converges to 6.99%. Approximate bands (CT DRS not fetchable) —
// VERIFY against CT-1040 Tax Calculation Schedule (Table D). Table C (the small
// 2% add-back) is OMITTED as immaterial (≤~$180) and unverifiable.
const CT_RECAPTURE = {
  single:            { start: 200000, band: 90000 },
  married_separate:  { start: 200000, band: 90000 },
  married_joint:     { start: 400000, band: 180000 },
  head_of_household: { start: 320000, band: 140000 },
};
const ctRecapture = (tax, taxableIncome, agi, filingStatus, inf, brackets) => {
  const p = CT_RECAPTURE[filingStatus] || CT_RECAPTURE.single;
  const start = p.start * inf;
  if (agi <= start) return tax;
  // Top marginal rate reached at this taxable income.
  let topRate = brackets[0].rate;
  for (const b of brackets) { if (taxableIncome > b.min * inf) topRate = b.rate; }
  const flatTax = topRate * taxableIncome;            // tax if ALL income at top rate
  const benefit = Math.max(0, flatTax - tax);         // dollar benefit of lower brackets
  const fraction = Math.min(Math.max(agi - start, 0), p.band * inf) / (p.band * inf);
  return tax + benefit * fraction;
};

// ── VIRGINIA ── age deduction (an `exclusionFn`). Filers 65+ get a $12,000
// deduction per person, reduced $1 for every $1 of AGI over $50,000 (single) /
// $75,000 (married). VA brackets and std deduction are statutory and NOT indexed.
// SS fully exempt. No local income tax in VA.
// Source: https://www.tax.virginia.gov/age-deduction
const vaAgeDeduction = ({ filingStatus, agi, primaryAge, spouseAge }) => {
  let count = 0;
  if ((primaryAge || 0) >= 65) count++;
  if (filingStatus === 'married_joint' && (spouseAge || 0) >= 65) count++;
  if (count === 0) return 0;
  const base = 12000 * count;
  const threshold = filingStatus === 'married_joint' ? 75000 : 50000;
  const reduction = Math.max(0, agi - threshold);
  return Math.max(0, base - reduction);
};

// ── WISCONSIN ── Sliding-Scale Standard Deduction (SSSD): starts at a max, then
// phases down by a per-status rate once WAGI exceeds a start point, to $0. 2025-ish
// parameters (WI indexes annually → inflationIndexed handles forward years). Exact
// table is in Form 1 instructions p.35. STILL TO VERIFY: max/start/rate — no
// source reached from here states them, and they are 2025-ish values.
// Source: https://www.revenue.wi.gov/TaxForms2025/2025-Form1-Inst.pdf
const WI_SSSD = {
  single:            { max: 13930, start: 19310, rate: 0.12 },
  head_of_household: { max: 17980, start: 19310, rate: 0.22515 },
  married_joint:     { max: 25890, start: 26810, rate: 0.19778 },
  married_separate:  { max: 12290, start: 12730, rate: 0.19778 },
};
const getWisconsinStandardDeduction = (agi, filingStatus, inf) => {
  const p = WI_SSSD[filingStatus] || WI_SSSD.single;
  const max = p.max * inf;
  const start = p.start * inf;
  if (agi <= start) return max;
  return Math.max(0, max - p.rate * (agi - start));
};
// WI retirement exclusion (2025 Act 15): up to $24,000 of qualified retirement
// income per person age 67+ ($48k MFJ if both qualify). Excludes SS (already
// untaxed). The smaller low-income $5k subtraction is omitted.
const wiRetirementExclusion = ({ retirementIncome, qualifiedWithdrawals, filingStatus, primaryAge, spouseAge }) => {
  const base = (retirementIncome || 0) + (qualifiedWithdrawals || 0);
  let cap = 0;
  if ((primaryAge || 0) >= 67) cap += 24000;
  if (filingStatus === 'married_joint' && (spouseAge || 0) >= 67) cap += 24000;
  return Math.min(base, cap);
};

// ── MAINE ── std deduction = federal std deduction, phased out for high earners
// (single: full ≤$100k, $0 by $175k; MFJ: full ≤$200,050, $0 by ~$350,150). ME
// indexes annually → inflationIndexed. Source: 2025 Form 1040ME instructions.
const getMaineStandardDeduction = (agi, filingStatus, inf) => {
  const base = (STANDARD_DEDUCTION_2026[filingStatus] || STANDARD_DEDUCTION_2026.single) * inf;
  const start = (filingStatus === 'married_joint' ? 200050
    : filingStatus === 'married_separate' ? 100025 : 100000) * inf;
  const range = (filingStatus === 'married_joint' ? 150100 : 75000) * inf;
  if (agi <= start) return base;
  if (agi >= start + range) return 0;
  return base * (1 - (agi - start) / range);
};
// ME pension income deduction: tied to Social Security's maximum annual benefit —
// $48,216/person for 2025 (exactly $4,018 × 12, which is what confirms the tie),
// so $49,824 for 2026 ($4,152 × 12, the figure this file already uses for MO).
// REDUCED by ALL Social Security and railroad retirement received, taxable and
// nontaxable (Maine Revenue Services FAQ) — it was being reduced by the taxable
// slice only. Phased out from $125k single / $187.5k HOH / $250k MFJ of Maine AGI
// (2025 law; MRS gives the starts). SS itself is exempt in ME.
// STILL TO VERIFY: the phase-out WIDTH, approximated at $25k — not confirmed by
// a source reached from here. Source: 2025 Form 1040ME instructions; MRS FAQ.
const ME_PENSION_CAP = 49824;
const maineRetirementExclusion = ({ retirementIncome, qualifiedWithdrawals, totalSS, filingStatus, inf, agi }) => {
  const base = (retirementIncome || 0) + (qualifiedWithdrawals || 0);
  const taxpayers = filingStatus === 'married_joint' ? 2 : 1;
  let cap = Math.max(0, ME_PENSION_CAP * taxpayers * inf - (totalSS || 0));
  const start = (filingStatus === 'married_joint' ? 250000
    : filingStatus === 'head_of_household' ? 187500 : 125000) * inf;
  const range = 25000 * inf;
  let frac = 1;
  if (agi >= start + range) frac = 0;
  else if (agi > start) frac = (start + range - agi) / range;
  cap *= frac;
  return Math.min(base, cap);
};

// ── MARYLAND ── pension exclusion (an `exclusionFn`): age 65+ may exclude up to
// $40,600/person for 2026 ($41,200 for 2025 — the cap FELL, per the Comptroller's
// published figures), REDUCED dollar-for-dollar by ALL Social Security and
// railroad retirement received, not just the taxable part. MD does not tax SS.
// Sources: Comptroller of Maryland pension exclusion guidance (KB0010012);
// Bloomberg Tax on the 2025/2026 figures.
// KNOWN LIMITATION: the exclusion covers employer plans (401k/403b/457b and
// pensions) but NOT IRA distributions. The engine passes all pre-tax
// withdrawals together, so an IRA-heavy MD plan over-excludes; separating them
// needs withdrawals by account type carried through the solver's estimate.
// The personal-exemption high-income phaseout is also omitted. Local (county)
// income tax and the 2% high-income capital-gains surtax are intentionally NOT
// modeled (app knows state only). Source: https://www.marylandtaxes.gov
const MD_PENSION_CAP = 40600;
const mdPensionExclusion = ({ retirementIncome, qualifiedWithdrawals, totalSS, filingStatus, primaryAge, spouseAge }) => {
  let persons = 0;
  if ((primaryAge || 0) >= 65) persons++;
  if (filingStatus === 'married_joint' && (spouseAge || 0) >= 65) persons++;
  if (persons === 0) return 0;
  const base = (retirementIncome || 0) + (qualifiedWithdrawals || 0);
  const cap = Math.max(0, MD_PENSION_CAP * persons - (totalSS || 0));
  return Math.min(base, cap);
};

// ── DELAWARE ── pension/retirement exclusion (an `exclusionFn`): age 60+ may
// exclude up to $12,500/person of eligible retirement income (under 60: $2,000).
// The separate $2,500 age-65 additional standard deduction is handled via
// over65Exclusion. SS exempt. Source: 30 Del. C. §1106.
const deRetirementExclusion = ({ retirementIncome, qualifiedWithdrawals, filingStatus, primaryAge, spouseAge }) => {
  const base = (retirementIncome || 0) + (qualifiedWithdrawals || 0);
  let cap = 0;
  cap += (primaryAge || 0) >= 60 ? 12500 : 2000;
  if (filingStatus === 'married_joint') cap += (spouseAge || 0) >= 60 ? 12500 : 2000;
  return Math.min(base, cap);
};

// ── RHODE ISLAND ── pension/annuity modification (an `exclusionFn`): at/above
// full retirement age (≈67), with federal AGI under the limit ($107,000 single /
// $133,750 MFJ, 2025), exclude up to $50,000/person of qualifying pension/annuity
// income. HARD income cliff. IRAs are technically ineligible, so we apply it only
// to pension income (retirementIncome), not 401k/IRA withdrawals. RI TAXES SS
// (binary flag; the FRA/income SS modification is intentionally not modeled).
// Source: https://tax.ri.gov (2025 Retirement Income Tax Guide).
const riRetirementExclusion = ({ retirementIncome, filingStatus, primaryAge, spouseAge, agi, inf }) => {
  const limit = (filingStatus === 'married_joint' ? 133750 : 107000) * inf;
  if (agi > limit) return 0;
  let cap = 0;
  if ((primaryAge || 0) >= 67) cap += 50000 * inf;
  if (filingStatus === 'married_joint' && (spouseAge || 0) >= 67) cap += 50000 * inf;
  return Math.min(retirementIncome || 0, cap);
};

// ── ARKANSAS ── $6,000/person retirement-income exclusion for age 59½+ (an
// `exclusionFn`). SS exempt. The high-income bracket-adjustment smoothing
// ($92k–$95k) is omitted. Source: Ark. Code §26-51-307.
const arRetirementExclusion = ({ retirementIncome, qualifiedWithdrawals, filingStatus, primaryAge, spouseAge }) => {
  const base = (retirementIncome || 0) + (qualifiedWithdrawals || 0);
  let cap = 0;
  if ((primaryAge || 0) >= 59.5) cap += 6000;
  if (filingStatus === 'married_joint' && (spouseAge || 0) >= 59.5) cap += 6000;
  return Math.min(base, cap);
};

// ── OKLAHOMA ── $10,000/person exclusion of qualifying retirement income
// (pension/401k/IRA), no age test (an `exclusionFn`). SS exempt.
// Source: 68 O.S. §2358(E).
const okRetirementExclusion = ({ retirementIncome, qualifiedWithdrawals, filingStatus }) => {
  const base = (retirementIncome || 0) + (qualifiedWithdrawals || 0);
  const cap = 10000 * (filingStatus === 'married_joint' ? 2 : 1);
  return Math.min(base, cap);
};

// ── SOUTH CAROLINA ── retirement-income deduction: $10,000/person under 65,
// $15,000/person at 65+ (an `exclusionFn`). SS exempt. The separate $15k general
// age-65 deduction is omitted to avoid double-counting. Source: S.C. Code §12-6-1170.
// ── SOUTH CAROLINA ── H.4216 (Act 110), signed March 30, 2026, effective for tax
// year 2026: SC decouples from the federal standard and itemized deductions and
// replaces them with the SC Income Adjusted Deduction. Statute text: $15,000
// single/MFS, $22,500 HOH, $30,000 MFJ, "reduced by a fraction whereby the
// numerator is the amount the taxpayer's federal adjusted gross income exceeds
// forty thousand dollars and the denominator is fifty-five thousand" (single) —
// $0 at $95,000; HOH $60,000–$142,500; MFJ $80,000–$190,000. The brackets are
// indexed under §12-6-520; nothing found indexes the SCIAD amounts, so they are
// held at their statutory dollars (`inf` deliberately unused).
// Sources: dor.sc.gov "Information about H. 4216"; scstatehouse.gov bill 4216
// text and RFA fiscal impact statement (2026-02-24); governor.sc.gov (signing).
const SC_SCIAD = {
  single:            { max: 15000, start: 40000, span: 55000 },
  married_separate:  { max: 15000, start: 40000, span: 55000 },
  head_of_household: { max: 22500, start: 60000, span: 82500 },
  married_joint:     { max: 30000, start: 80000, span: 110000 },
};
const getSouthCarolinaSCIAD = (agi, filingStatus, inf, extra = {}) => {
  const p = SC_SCIAD[filingStatus] || SC_SCIAD.single;
  const fedAGI = Number.isFinite(extra.federalAGI) ? extra.federalAGI : agi;
  if (fedAGI <= p.start) return p.max;
  return Math.max(0, p.max * (1 - (fedAGI - p.start) / p.span));
};
const scRetirementExclusion = ({ retirementIncome, qualifiedWithdrawals, filingStatus, primaryAge, spouseAge }) => {
  const base = (retirementIncome || 0) + (qualifiedWithdrawals || 0);
  let cap = (primaryAge || 0) >= 65 ? 15000 : 10000;
  if (filingStatus === 'married_joint') cap += (spouseAge || 0) >= 65 ? 15000 : 10000;
  return Math.min(base, cap);
};

// Per-state progressive tax configuration. Keyed by state name. Add states here
// to route them through calculateStateTaxProgressive instead of the flat path.
// ── FLAT-RATE STATES WITH RETIREMENT BREAKS ──────────────────────────────────
// One rate each, but a retirement exclusion large enough to change a retiree's
// bill by thousands a year, so they run through the configured engine below
// instead of the flat path. Each function gets the household's pension income
// and its pre-tax withdrawals and RMDs (Roth conversions are not counted, which
// errs toward more tax) and the two ages. Where the law applies the break per
// person, the household's income is shared between the people who qualify.
const flatStateBrackets = (rate) => ({ single: [{ min: 0, max: Infinity, rate }] });
const stateAges = (primaryAge, spouseAge, filingStatus) =>
  filingStatus === 'married_joint' ? [primaryAge || 0, spouseAge || 0] : [primaryAge || 0];
const retirementBase = (retirementIncome, qualifiedWithdrawals) =>
  Math.max(0, (retirementIncome || 0) + (qualifiedWithdrawals || 0));

// IOWA — Iowa Code §422.7 (HF 2317, 2022): from 2023 all retirement income is
// excluded for a taxpayer 55 or older (Iowa Dept. of Revenue). Per person in law;
// the plan does not record whose account a withdrawal came from, so the
// household's is excluded once either spouse qualifies.
const iaRetirementExclusion = ({ retirementIncome, qualifiedWithdrawals, primaryAge, spouseAge, filingStatus }) =>
  stateAges(primaryAge, spouseAge, filingStatus).some(a => a >= 55) ? retirementBase(retirementIncome, qualifiedWithdrawals) : 0;

// GEORGIA — O.C.G.A. §48-7-27(a)(5); Georgia DOR, Retirement Income Exclusion:
// up to $35,000 a person aged 62–64 and $65,000 at 65+, each spouse separately,
// not indexed. Georgia's exclusion also covers interest, dividends, capital gains
// and rents, which the engine does not pass here, so this is a lower bound.
const gaRetirementExclusion = ({ retirementIncome, qualifiedWithdrawals, primaryAge, spouseAge, filingStatus }) => {
  const cap = stateAges(primaryAge, spouseAge, filingStatus).reduce((t, a) => t + (a >= 65 ? 65000 : a >= 62 ? 35000 : 0), 0);
  return Math.min(cap, retirementBase(retirementIncome, qualifiedWithdrawals));
};

// MICHIGAN — Public Act 4 of 2023, fully phased in for 2026 (Michigan Treasury;
// Office of Retirement Services): every retiree may deduct retirement and
// pension benefits up to $67,610 single / $135,220 joint, indexed. Pensions
// count at any age; IRA and 401(k) withdrawals from 59½ (taken here as 60).
const miRetirementDeduction = ({ retirementIncome, qualifiedWithdrawals, primaryAge, spouseAge, filingStatus, inf }) => {
  const of60 = stateAges(primaryAge, spouseAge, filingStatus).some(a => a >= 60);
  const cap = (filingStatus === 'married_joint' ? 135220 : 67610) * (inf || 1);
  return Math.min(cap, Math.max(0, retirementIncome || 0) + (of60 ? Math.max(0, qualifiedWithdrawals || 0) : 0));
};

// COLORADO — C.R.S. §39-22-104(4)(f), (4)(g); Colorado DOR, Social Security,
// Pensions and Annuities (2025). Social Security is subtracted in full from 65,
// and from 55 when federal AGI is under $75,000 ($95,000 joint), otherwise up to
// $20,000. The pension subtraction is $24,000 a person at 65+ and $20,000 at
// 55–64, less the Social Security already subtracted. Colorado is in
// STATES_THAT_TAX_SS, so the taxable benefit is still in AGI when this runs.
const coRetirementSubtraction = ({ retirementIncome, qualifiedWithdrawals, taxableSS, primaryAge, spouseAge, filingStatus, grossIncome }) => {
  const ages = stateAges(primaryAge, spouseAge, filingStatus);
  const n65 = ages.filter(a => a >= 65).length;
  const n55 = ages.filter(a => a >= 55 && a < 65).length;
  if (!n65 && !n55) return 0;
  const ss = Math.max(0, taxableSS || 0);
  const underLine = grossIncome <= (filingStatus === 'married_joint' ? 95000 : 75000);
  const ssSub = (n65 || underLine) ? ss : Math.min(ss, 20000 * n55);
  const room = Math.max(0, 24000 * n65 + 20000 * n55 - ssSub);
  return ssSub + Math.min(room, retirementBase(retirementIncome, qualifiedWithdrawals));
};

// KENTUCKY — KRS 141.019; 2025 Form 740 instructions: up to $31,110 of pension,
// annuity, IRA and 401(k) income a person, any age, each spouse separately. Not
// indexed (so the function ignores `inf`).
const kyPensionExclusion = ({ retirementIncome, qualifiedWithdrawals, filingStatus }) =>
  Math.min(31110 * (filingStatus === 'married_joint' ? 2 : 1), retirementBase(retirementIncome, qualifiedWithdrawals));

// LOUISIANA — Act 11 of the 2024 Third Extraordinary Session; Louisiana DOR: from
// 2025, $12,000 of retirement income a person at 65+, CPI-indexed. Federal and
// Louisiana public pensions are exempt in full, but the plan does not record a
// pension's payer, so they get only this exemption here (errs toward more tax).
const laRetirementExemption = ({ retirementIncome, qualifiedWithdrawals, primaryAge, spouseAge, filingStatus, inf }) => {
  const n65 = stateAges(primaryAge, spouseAge, filingStatus).filter(a => a >= 65).length;
  return Math.min(12000 * n65 * (inf || 1), retirementBase(retirementIncome, qualifiedWithdrawals));
};

const STATE_TAX_CONFIG = {
  // ── THE FLAT-RATE STATES WITH RETIREMENT BREAKS (functions above) ──
  // Iowa: flat 3.8% from 2025 (SF 2442); from 2023 Iowa starts from federal
  // taxable income. Social Security exempt.
  Iowa: {
    inflationIndexed: false,
    brackets: flatStateBrackets(0.038),
    stdDeduction: { mode: 'federal_taxable' },
    exemption: null, federalDeductible: false,
    retirement: { exclusionFn: iaRetirementExclusion },
    recapture: null,
  },
  // Georgia: 4.99% for 2026 (HB 463, signed May 11, 2026; further cuts are
  // conditional and not assumed). Standard deduction $15,000, $30,000 joint, not
  // indexed; no personal exemption since 2024. Social Security exempt.
  Georgia: {
    inflationIndexed: false,
    brackets: flatStateBrackets(0.0499),
    stdDeduction: { mode: 'fixed', single: 15000, married_separate: 15000, head_of_household: 15000, married_joint: 30000 },
    exemption: null, federalDeductible: false,
    retirement: { exclusionFn: gaRetirementExclusion },
    recapture: null,
  },
  // Michigan: 4.25%. No standard deduction; a personal exemption of $5,900 a
  // person (2026), indexed. Social Security exempt.
  Michigan: {
    inflationIndexed: true,
    brackets: flatStateBrackets(0.0425),
    stdDeduction: { mode: 'none' },
    exemption: { mode: 'deduction', single: 5900, married_separate: 5900, head_of_household: 5900, married_joint: 11800 },
    federalDeductible: false,
    retirement: { exclusionFn: miRetirementDeduction },
    recapture: null,
  },
  // Colorado: 4.4%, on federal taxable income.
  Colorado: {
    inflationIndexed: false,
    brackets: flatStateBrackets(0.044),
    stdDeduction: { mode: 'federal_taxable' },
    exemption: null, federalDeductible: false,
    retirement: { exclusionFn: coRetirementSubtraction },
    recapture: null,
  },
  // Kentucky: 3.5% for 2026. Standard deduction $3,360 (2026), indexed; a
  // married couple filing a combined return takes one each. Social Security exempt.
  Kentucky: {
    inflationIndexed: true,
    brackets: flatStateBrackets(0.035),
    stdDeduction: { mode: 'fixed', single: 3360, married_separate: 3360, head_of_household: 3360, married_joint: 6720 },
    exemption: null, federalDeductible: false,
    retirement: { exclusionFn: kyPensionExclusion },
    recapture: null,
  },
  // Louisiana: flat 3% from 2025 (Act 11). Standard deduction $12,500, doubled
  // for joint and head of household, CPI-indexed from 2026. Social Security exempt.
  Louisiana: {
    inflationIndexed: true,
    brackets: flatStateBrackets(0.03),
    stdDeduction: { mode: 'fixed', single: 12500, married_separate: 12500, head_of_household: 25000, married_joint: 25000 },
    exemption: null, federalDeductible: false,
    retirement: { exclusionFn: laRetirementExemption },
    recapture: null,
  },

  // ── ALABAMA ── reference implementation (sliding std deduction, full federal
  // deductibility, over-65 exclusion, SS + pension exempt, NOT inflation-indexed).
  // Source: Alabama DOR §40-18-15/§40-18-19.
  Alabama: {
    inflationIndexed: false,
    brackets: ALABAMA_TAX_BRACKETS,
    stdDeduction: { mode: 'sliding', fn: getAlabamaStandardDeduction },
    exemption: { mode: 'deduction', ...ALABAMA_PERSONAL_EXEMPTION },
    federalDeductible: true, // full, uncapped
    retirement: { pensionExempt: true, over65Exclusion: ALABAMA_OVER_65_RETIREMENT_EXCLUSION, over65Age: 65 },
    recapture: null,
  },

  // ── CALIFORNIA ── 9 brackets + 1% Mental Health Services Tax (MHST) over $1M.
  // CA fully taxes pensions/401k/IRA; exempts Social Security. Personal exemption
  // is a CREDIT ($153/filer), not a deduction. CA indexes brackets/std-deduction/
  // credit annually by CA-CPI → inflationIndexed. The $1M MHST threshold is NOT
  // indexed (applied as a flat surtax via the recapture hook).
  // Base = 2025 FTB Form 540 schedules (the 2026-indexed schedule publishes ~late
  // 2026; the engine inflates the base forward). MFS shares the single schedule;
  // MFJ = 2× single. HOH (Schedule Z) is the FTB's published 2025 schedule —
  // it was "reconstructed" and every threshold was slightly off. Confirmed from
  // the FTB 2025 540 rate schedules: 22,173 / 52,530 / 67,716 / 83,805 / 98,990 /
  // 505,208 / 606,251. The 12.3% threshold (1,010,417) is derived: both confirmed
  // upper thresholds are exactly 3.00% above 2024, and so is this one. The old
  // 1,010,924 differed by $5 of tax.
  // Source: https://www.ftb.ca.gov/forms/2025/2025-540-tax-rate-schedules.pdf
  California: {
    inflationIndexed: true,
    brackets: {
      single: [
        { min: 0, max: 11079, rate: 0.01 }, { min: 11079, max: 26264, rate: 0.02 },
        { min: 26264, max: 41452, rate: 0.04 }, { min: 41452, max: 57542, rate: 0.06 },
        { min: 57542, max: 72724, rate: 0.08 }, { min: 72724, max: 371479, rate: 0.093 },
        { min: 371479, max: 445771, rate: 0.103 }, { min: 445771, max: 742953, rate: 0.113 },
        { min: 742953, max: Infinity, rate: 0.123 },
      ],
      married_separate: [
        { min: 0, max: 11079, rate: 0.01 }, { min: 11079, max: 26264, rate: 0.02 },
        { min: 26264, max: 41452, rate: 0.04 }, { min: 41452, max: 57542, rate: 0.06 },
        { min: 57542, max: 72724, rate: 0.08 }, { min: 72724, max: 371479, rate: 0.093 },
        { min: 371479, max: 445771, rate: 0.103 }, { min: 445771, max: 742953, rate: 0.113 },
        { min: 742953, max: Infinity, rate: 0.123 },
      ],
      married_joint: [
        { min: 0, max: 22158, rate: 0.01 }, { min: 22158, max: 52528, rate: 0.02 },
        { min: 52528, max: 82904, rate: 0.04 }, { min: 82904, max: 115084, rate: 0.06 },
        { min: 115084, max: 145448, rate: 0.08 }, { min: 145448, max: 742958, rate: 0.093 },
        { min: 742958, max: 891542, rate: 0.103 }, { min: 891542, max: 1485906, rate: 0.113 },
        { min: 1485906, max: Infinity, rate: 0.123 },
      ],
      head_of_household: [
        { min: 0, max: 22173, rate: 0.01 }, { min: 22173, max: 52530, rate: 0.02 },
        { min: 52530, max: 67716, rate: 0.04 }, { min: 67716, max: 83805, rate: 0.06 },
        { min: 83805, max: 98990, rate: 0.08 }, { min: 98990, max: 505208, rate: 0.093 },
        { min: 505208, max: 606251, rate: 0.103 }, { min: 606251, max: 1010417, rate: 0.113 },
        { min: 1010417, max: Infinity, rate: 0.123 },
      ],
    },
    stdDeduction: { mode: 'fixed', single: 5706, married_separate: 5706, married_joint: 11412, head_of_household: 11412 },
    exemption: { mode: 'credit', single: 153, married_separate: 153, married_joint: 306, head_of_household: 153 },
    federalDeductible: false,
    retirement: {}, // pensions fully taxable; SS exempt via STATES_THAT_TAX_SS (CA not listed)
    // 1% Mental Health Services Tax on taxable income over $1,000,000 (not indexed).
    recapture: (tax, taxableIncome) => tax + 0.01 * Math.max(0, taxableIncome - 1000000),
  },

  // ── NEW YORK ── 9 brackets (2026 partial rate cut on first five) + benefit
  // recapture. No personal/spousal exemption. Exempts SS; $20k private pension
  // exclusion (59½+) plus full govt-pension exemption (modeled conservatively as
  // $20k). NY does NOT index brackets/std-deduction → inflationIndexed false.
  // 2026 rates per Ch.59 Laws of 2025 (Part A); thresholds statutory.
  // Source: https://www.tax.ny.gov/pdf/current_forms/it/it201i.pdf
  'New York': {
    inflationIndexed: false,
    brackets: {
      single: [
        { min: 0, max: 8500, rate: 0.039 }, { min: 8500, max: 11700, rate: 0.044 },
        { min: 11700, max: 13900, rate: 0.0515 }, { min: 13900, max: 80650, rate: 0.054 },
        { min: 80650, max: 215400, rate: 0.059 }, { min: 215400, max: 1077550, rate: 0.0685 },
        { min: 1077550, max: 5000000, rate: 0.0965 }, { min: 5000000, max: 25000000, rate: 0.103 },
        { min: 25000000, max: Infinity, rate: 0.109 },
      ],
      married_separate: [
        { min: 0, max: 8500, rate: 0.039 }, { min: 8500, max: 11700, rate: 0.044 },
        { min: 11700, max: 13900, rate: 0.0515 }, { min: 13900, max: 80650, rate: 0.054 },
        { min: 80650, max: 215400, rate: 0.059 }, { min: 215400, max: 1077550, rate: 0.0685 },
        { min: 1077550, max: 5000000, rate: 0.0965 }, { min: 5000000, max: 25000000, rate: 0.103 },
        { min: 25000000, max: Infinity, rate: 0.109 },
      ],
      married_joint: [
        { min: 0, max: 17150, rate: 0.039 }, { min: 17150, max: 23600, rate: 0.044 },
        { min: 23600, max: 27900, rate: 0.0515 }, { min: 27900, max: 161550, rate: 0.054 },
        { min: 161550, max: 323200, rate: 0.059 }, { min: 323200, max: 2155350, rate: 0.0685 },
        { min: 2155350, max: 5000000, rate: 0.0965 }, { min: 5000000, max: 25000000, rate: 0.103 },
        { min: 25000000, max: Infinity, rate: 0.109 },
      ],
      head_of_household: [
        { min: 0, max: 12800, rate: 0.039 }, { min: 12800, max: 17650, rate: 0.044 },
        { min: 17650, max: 20900, rate: 0.0515 }, { min: 20900, max: 107650, rate: 0.054 },
        { min: 107650, max: 269300, rate: 0.059 }, { min: 269300, max: 1616450, rate: 0.0685 },
        { min: 1616450, max: 5000000, rate: 0.0965 }, { min: 5000000, max: 25000000, rate: 0.103 },
        { min: 25000000, max: Infinity, rate: 0.109 },
      ],
    },
    stdDeduction: { mode: 'fixed', single: 8000, married_separate: 8000, married_joint: 16050, head_of_household: 11200 },
    exemption: { mode: 'none' },
    federalDeductible: false,
    retirement: { exclusionFn: nyRetirementExclusion },
    recapture: nyBenefitRecapture,
  },

  // ── NEW JERSEY ── gross income tax: NO standard deduction. Single/MFS share a
  // 7-bracket schedule; MFJ/HOH/QSS share an 8-bracket schedule (extra 2.45%
  // bracket). $1,000 personal exemption (deduction); +$1,000 age-65 and phased
  // pension exclusion handled in njRetirementExclusion. Exempts SS. NJ does NOT
  // index → inflationIndexed false. Amounts statutory.
  // Source: https://www.nj.gov/treasury/taxation/taxtables.shtml
  'New Jersey': {
    inflationIndexed: false,
    brackets: {
      single: [
        { min: 0, max: 20000, rate: 0.014 }, { min: 20000, max: 35000, rate: 0.0175 },
        { min: 35000, max: 40000, rate: 0.035 }, { min: 40000, max: 75000, rate: 0.05525 },
        { min: 75000, max: 500000, rate: 0.0637 }, { min: 500000, max: 1000000, rate: 0.0897 },
        { min: 1000000, max: Infinity, rate: 0.1075 },
      ],
      married_separate: [
        { min: 0, max: 20000, rate: 0.014 }, { min: 20000, max: 35000, rate: 0.0175 },
        { min: 35000, max: 40000, rate: 0.035 }, { min: 40000, max: 75000, rate: 0.05525 },
        { min: 75000, max: 500000, rate: 0.0637 }, { min: 500000, max: 1000000, rate: 0.0897 },
        { min: 1000000, max: Infinity, rate: 0.1075 },
      ],
      married_joint: [
        { min: 0, max: 20000, rate: 0.014 }, { min: 20000, max: 50000, rate: 0.0175 },
        { min: 50000, max: 70000, rate: 0.0245 }, { min: 70000, max: 80000, rate: 0.035 },
        { min: 80000, max: 150000, rate: 0.05525 }, { min: 150000, max: 500000, rate: 0.0637 },
        { min: 500000, max: 1000000, rate: 0.0897 }, { min: 1000000, max: Infinity, rate: 0.1075 },
      ],
      head_of_household: [
        { min: 0, max: 20000, rate: 0.014 }, { min: 20000, max: 50000, rate: 0.0175 },
        { min: 50000, max: 70000, rate: 0.0245 }, { min: 70000, max: 80000, rate: 0.035 },
        { min: 80000, max: 150000, rate: 0.05525 }, { min: 150000, max: 500000, rate: 0.0637 },
        { min: 500000, max: 1000000, rate: 0.0897 }, { min: 1000000, max: Infinity, rate: 0.1075 },
      ],
    },
    stdDeduction: { mode: 'none' },
    exemption: { mode: 'deduction', single: 1000, married_separate: 1000, married_joint: 2000, head_of_household: 1000 },
    federalDeductible: false,
    retirement: { exclusionFn: njRetirementExclusion },
    recapture: null,
  },

  // ── HAWAII ── 12 brackets (most of any state), 1.4%–11.0% (Act 46, SLH 2024 /
  // GAP II schedule effective 2025; rates unchanged for 2026). MFS shares the
  // single schedule; MFJ = 2× single thresholds; HOH = 1.5× single
  // (the top HOH threshold, $487,500, and the $12,000 HOH deduction are confirmed
  // and match this construction; the lower HOH thresholds are not individually
  // confirmed). Act 46 widens the brackets again in 2027 and 2029 — NOT modeled,
  // so later projection years overstate HI tax somewhat. Own standard
  // deduction (2026 step-up: single $8,000 / MFJ $16,000 / HOH $12,000) and a
  // $1,144 deduction-mode personal exemption per filer. Exempts SS and
  // employer-funded pensions (pensionExempt); 401k/IRA distributions stay
  // taxable. NOT CPI-indexed — increases are statutory step phase-ins, so we use
  // the static 2026 figures (per the "don't hardcode future scheduled cuts"
  // decision) → inflationIndexed false. The high-income personal-exemption
  // cutout (AGI > $250k single / $500k MFJ) is omitted (rare for retirees).
  // Source: https://tax.hawaii.gov/forms/d_25table-on/ ; Act 46, SLH 2024.
  Hawaii: {
    inflationIndexed: false,
    brackets: {
      single: [
        { min: 0, max: 9600, rate: 0.014 }, { min: 9600, max: 14400, rate: 0.032 },
        { min: 14400, max: 19200, rate: 0.055 }, { min: 19200, max: 24000, rate: 0.064 },
        { min: 24000, max: 36000, rate: 0.068 }, { min: 36000, max: 48000, rate: 0.072 },
        { min: 48000, max: 125000, rate: 0.076 }, { min: 125000, max: 175000, rate: 0.079 },
        { min: 175000, max: 225000, rate: 0.0825 }, { min: 225000, max: 275000, rate: 0.09 },
        { min: 275000, max: 325000, rate: 0.10 }, { min: 325000, max: Infinity, rate: 0.11 },
      ],
      married_separate: [
        { min: 0, max: 9600, rate: 0.014 }, { min: 9600, max: 14400, rate: 0.032 },
        { min: 14400, max: 19200, rate: 0.055 }, { min: 19200, max: 24000, rate: 0.064 },
        { min: 24000, max: 36000, rate: 0.068 }, { min: 36000, max: 48000, rate: 0.072 },
        { min: 48000, max: 125000, rate: 0.076 }, { min: 125000, max: 175000, rate: 0.079 },
        { min: 175000, max: 225000, rate: 0.0825 }, { min: 225000, max: 275000, rate: 0.09 },
        { min: 275000, max: 325000, rate: 0.10 }, { min: 325000, max: Infinity, rate: 0.11 },
      ],
      married_joint: [
        { min: 0, max: 19200, rate: 0.014 }, { min: 19200, max: 28800, rate: 0.032 },
        { min: 28800, max: 38400, rate: 0.055 }, { min: 38400, max: 48000, rate: 0.064 },
        { min: 48000, max: 72000, rate: 0.068 }, { min: 72000, max: 96000, rate: 0.072 },
        { min: 96000, max: 250000, rate: 0.076 }, { min: 250000, max: 350000, rate: 0.079 },
        { min: 350000, max: 450000, rate: 0.0825 }, { min: 450000, max: 550000, rate: 0.09 },
        { min: 550000, max: 650000, rate: 0.10 }, { min: 650000, max: Infinity, rate: 0.11 },
      ],
      head_of_household: [
        { min: 0, max: 14400, rate: 0.014 }, { min: 14400, max: 21600, rate: 0.032 },
        { min: 21600, max: 28800, rate: 0.055 }, { min: 28800, max: 36000, rate: 0.064 },
        { min: 36000, max: 54000, rate: 0.068 }, { min: 54000, max: 72000, rate: 0.072 },
        { min: 72000, max: 187500, rate: 0.076 }, { min: 187500, max: 262500, rate: 0.079 },
        { min: 262500, max: 337500, rate: 0.0825 }, { min: 337500, max: 412500, rate: 0.09 },
        { min: 412500, max: 487500, rate: 0.10 }, { min: 487500, max: Infinity, rate: 0.11 },
      ],
    },
    stdDeduction: { mode: 'fixed', single: 8000, married_separate: 8000, married_joint: 16000, head_of_household: 12000 },
    exemption: { mode: 'deduction', single: 1144, married_separate: 1144, married_joint: 2288, head_of_household: 1144 },
    federalDeductible: false,
    retirement: { pensionExempt: true }, // employer-funded pensions exempt; 401k/IRA taxable; SS exempt (HI not in STATES_THAT_TAX_SS)
    recapture: null,
  },

  // ── OREGON ── 4 brackets (4.75/6.75/8.75/9.9%). Federal income tax is
  // deductible but CAPPED + AGI-phased (orFederalSubtraction). Own standard
  // deduction (2025 base, CPI-indexed forward). Personal exemption is a CREDIT
  // ($256/filer 2025 base). Exempts SS; pensions/401k/IRA fully taxable (the
  // low-income retirement-income credit is omitted). MFS shares the single
  // schedule; HOH shares the MFJ schedule (OR statute). OR indexes brackets/
  // std-deduction/cap annually → inflationIndexed true. The exemption-credit
  // phaseout (federal AGI > $100k single / $200k MFJ) is omitted (small credit).
  // Local Portland-area taxes (Metro SHS, Multnomah PFA) are NOT modeled — the
  // app only knows state. Source: https://www.oregon.gov/dor/programs/individuals/pages/pit.aspx
  Oregon: {
    inflationIndexed: true,
    brackets: {
      single: [
        { min: 0, max: 4050, rate: 0.0475 }, { min: 4050, max: 10200, rate: 0.0675 },
        { min: 10200, max: 125000, rate: 0.0875 }, { min: 125000, max: Infinity, rate: 0.099 },
      ],
      married_separate: [
        { min: 0, max: 4050, rate: 0.0475 }, { min: 4050, max: 10200, rate: 0.0675 },
        { min: 10200, max: 125000, rate: 0.0875 }, { min: 125000, max: Infinity, rate: 0.099 },
      ],
      married_joint: [
        { min: 0, max: 8100, rate: 0.0475 }, { min: 8100, max: 20400, rate: 0.0675 },
        { min: 20400, max: 250000, rate: 0.0875 }, { min: 250000, max: Infinity, rate: 0.099 },
      ],
      head_of_household: [
        { min: 0, max: 8100, rate: 0.0475 }, { min: 8100, max: 20400, rate: 0.0675 },
        { min: 20400, max: 250000, rate: 0.0875 }, { min: 250000, max: Infinity, rate: 0.099 },
      ],
    },
    stdDeduction: { mode: 'fixed', single: 2835, married_separate: 2835, married_joint: 5670, head_of_household: 4560 },
    exemption: { mode: 'credit', single: 256, married_separate: 256, married_joint: 512, head_of_household: 256 },
    federalDeductible: orFederalSubtraction,
    retirement: {}, // pensions/401k/IRA taxable; SS exempt (OR not in STATES_THAT_TAX_SS)
    recapture: null,
  },

  // ── MINNESOTA ── 4 brackets (5.35/6.8/7.85/9.85%), 2026 figures published by
  // MN DOR (2025-12-16 release; indexed +2.369%). Federal-style standard
  // deduction (2026: single/MFS $15,300 / MFJ $30,600 / HOH $23,000). MN has NO
  // personal exemption (only a dependent exemption, not modeled). MN TAXES SS
  // (in STATES_THAT_TAX_SS) — the partial SS subtraction is intentionally not
  // modeled (binary SS decision); pensions/401k/IRA taxable. Brackets + std
  // deduction are CPI-indexed annually → inflationIndexed true.
  // Source: https://www.revenue.state.mn.us/minnesota-income-tax-rates-and-brackets
  Minnesota: {
    inflationIndexed: true,
    brackets: {
      single: [
        { min: 0, max: 33310, rate: 0.0535 }, { min: 33310, max: 109430, rate: 0.068 },
        { min: 109430, max: 203150, rate: 0.0785 }, { min: 203150, max: Infinity, rate: 0.0985 },
      ],
      married_separate: [
        { min: 0, max: 24350, rate: 0.0535 }, { min: 24350, max: 96740, rate: 0.068 },
        { min: 96740, max: 168965, rate: 0.0785 }, { min: 168965, max: Infinity, rate: 0.0985 },
      ],
      married_joint: [
        { min: 0, max: 48700, rate: 0.0535 }, { min: 48700, max: 193480, rate: 0.068 },
        { min: 193480, max: 337930, rate: 0.0785 }, { min: 337930, max: Infinity, rate: 0.0985 },
      ],
      head_of_household: [
        { min: 0, max: 41010, rate: 0.0535 }, { min: 41010, max: 164800, rate: 0.068 },
        { min: 164800, max: 270060, rate: 0.0785 }, { min: 270060, max: Infinity, rate: 0.0985 },
      ],
    },
    stdDeduction: { mode: 'fixed', single: 15300, married_separate: 15300, married_joint: 30600, head_of_household: 23000 },
    exemption: { mode: 'none' },
    federalDeductible: false,
    retirement: {}, // SS taxed (MN in STATES_THAT_TAX_SS); pensions/401k/IRA taxable
    recapture: null,
  },

  // ── CONNECTICUT ── 7 brackets by status; NO standard deduction. Personal
  // exemption (phased) and pension/IRA exclusion (phased) bundled in ctExclusions.
  // Table D benefit recapture flattens high earners toward 6.99% (ctRecapture);
  // tiny Table C 2% add-back omitted as immaterial/unverifiable. CT TAXES SS (in
  // STATES_THAT_TAX_SS) — partial SS subtraction not modeled (binary decision).
  // NOT inflation-indexed (CT brackets/exemptions are statutory, not CPI-tied).
  // Local income tax: none in CT. Source: https://portal.ct.gov/drs (CT-1040).
  Connecticut: {
    inflationIndexed: false,
    brackets: {
      single: [
        { min: 0, max: 10000, rate: 0.02 }, { min: 10000, max: 50000, rate: 0.045 },
        { min: 50000, max: 100000, rate: 0.055 }, { min: 100000, max: 200000, rate: 0.06 },
        { min: 200000, max: 250000, rate: 0.065 }, { min: 250000, max: 500000, rate: 0.069 },
        { min: 500000, max: Infinity, rate: 0.0699 },
      ],
      married_separate: [
        { min: 0, max: 10000, rate: 0.02 }, { min: 10000, max: 50000, rate: 0.045 },
        { min: 50000, max: 100000, rate: 0.055 }, { min: 100000, max: 200000, rate: 0.06 },
        { min: 200000, max: 250000, rate: 0.065 }, { min: 250000, max: 500000, rate: 0.069 },
        { min: 500000, max: Infinity, rate: 0.0699 },
      ],
      married_joint: [
        { min: 0, max: 20000, rate: 0.02 }, { min: 20000, max: 100000, rate: 0.045 },
        { min: 100000, max: 200000, rate: 0.055 }, { min: 200000, max: 400000, rate: 0.06 },
        { min: 400000, max: 500000, rate: 0.065 }, { min: 500000, max: 1000000, rate: 0.069 },
        { min: 1000000, max: Infinity, rate: 0.0699 },
      ],
      head_of_household: [
        { min: 0, max: 16000, rate: 0.02 }, { min: 16000, max: 80000, rate: 0.045 },
        { min: 80000, max: 160000, rate: 0.055 }, { min: 160000, max: 320000, rate: 0.06 },
        { min: 320000, max: 400000, rate: 0.065 }, { min: 400000, max: 800000, rate: 0.069 },
        { min: 800000, max: Infinity, rate: 0.0699 },
      ],
    },
    stdDeduction: { mode: 'none' },
    exemption: { mode: 'none' }, // personal exemption handled in ctExclusions (phased)
    federalDeductible: false,
    retirement: { exclusionFn: ctExclusions },
    recapture: ctRecapture,
  },

  // ── MISSOURI ── 2026: FLAT 4.7% (HB 798 collapsed the brackets; top rate cut).
  // Federal-tax deduction for individuals was ELIMINATED (SB 151) → federalDeductible
  // false. Standard deduction = federal std deduction + $4,000 (federal_plus mode).
  // Public-pension exclusion (capped, SS-reduced) modeled via moPublicPensionExclusion;
  // SS fully exempt (MO not in STATES_THAT_TAX_SS). Indexed forward.
  // Source: https://dor.mo.gov/ (MO-1040).
  Missouri: {
    inflationIndexed: true,
    brackets: {
      single:            [{ min: 0, max: Infinity, rate: 0.047 }],
      married_separate:  [{ min: 0, max: Infinity, rate: 0.047 }],
      married_joint:     [{ min: 0, max: Infinity, rate: 0.047 }],
      head_of_household: [{ min: 0, max: Infinity, rate: 0.047 }],
    },
    stdDeduction: { mode: 'federal_plus', offset: 4000 },
    exemption: { mode: 'none' },
    federalDeductible: false,
    retirement: { exclusionFn: moPublicPensionExclusion },
    recapture: null,
  },

  // ── MONTANA ── 2026: two brackets 4.7% / 5.65% (HB 337), starting from FEDERAL
  // TAXABLE INCOME (federal_taxable std deduction). SS now EXEMPT for 2026 (HB148)
  // → removed from STATES_THAT_TAX_SS. Federal-tax deduction repealed → false.
  // Over-65 subtraction ($5,500/person) modeled. Long-term capital-gains lower
  // rate (3.0%/4.1%) NOT modeled (engine has no LTCG split).
  // Source: https://mtrevenue.gov/ (Form 2).
  Montana: {
    inflationIndexed: true,
    brackets: {
      single:            [{ min: 0, max: 47500, rate: 0.047 }, { min: 47500, max: Infinity, rate: 0.0565 }],
      married_separate:  [{ min: 0, max: 47500, rate: 0.047 }, { min: 47500, max: Infinity, rate: 0.0565 }],
      married_joint:     [{ min: 0, max: 95000, rate: 0.047 }, { min: 95000, max: Infinity, rate: 0.0565 }],
      head_of_household: [{ min: 0, max: 71250, rate: 0.047 }, { min: 71250, max: Infinity, rate: 0.0565 }],
    },
    stdDeduction: { mode: 'federal_taxable' },
    exemption: { mode: 'none' },
    federalDeductible: false,
    retirement: { over65Exclusion: 5500, over65Age: 65 },
    recapture: null,
  },

  // ── VIRGINIA ── 4 brackets, FIRST-DOLLAR (bottom bracket starts at $0), SAME
  // for all filing statuses, and NOT inflation-indexed (statutory since 1990).
  // Std deduction statutory (2026: $8,750 single/HOH/MFS, $17,500 MFJ — the
  // post-2026 sunset to $6,000 is a scheduled future cut, intentionally NOT
  // modeled). $930/person personal exemption (deduction). Age deduction (65+,
  // income-phased) via vaAgeDeduction. SS exempt; no local income tax.
  // Source: https://www.tax.virginia.gov/income-tax-calculator
  Virginia: {
    inflationIndexed: false,
    brackets: {
      single: [
        { min: 0, max: 3000, rate: 0.02 }, { min: 3000, max: 5000, rate: 0.03 },
        { min: 5000, max: 17000, rate: 0.05 }, { min: 17000, max: Infinity, rate: 0.0575 },
      ],
      married_separate: [
        { min: 0, max: 3000, rate: 0.02 }, { min: 3000, max: 5000, rate: 0.03 },
        { min: 5000, max: 17000, rate: 0.05 }, { min: 17000, max: Infinity, rate: 0.0575 },
      ],
      married_joint: [
        { min: 0, max: 3000, rate: 0.02 }, { min: 3000, max: 5000, rate: 0.03 },
        { min: 5000, max: 17000, rate: 0.05 }, { min: 17000, max: Infinity, rate: 0.0575 },
      ],
      head_of_household: [
        { min: 0, max: 3000, rate: 0.02 }, { min: 3000, max: 5000, rate: 0.03 },
        { min: 5000, max: 17000, rate: 0.05 }, { min: 17000, max: Infinity, rate: 0.0575 },
      ],
    },
    stdDeduction: { mode: 'fixed', single: 8750, married_separate: 8750, married_joint: 17500, head_of_household: 8750 },
    exemption: { mode: 'deduction', single: 930, married_separate: 930, married_joint: 1860, head_of_household: 930 },
    federalDeductible: false,
    retirement: { exclusionFn: vaAgeDeduction },
    recapture: null,
  },

  // ── WISCONSIN ── 4 brackets 3.5/4.4/5.3/7.65% (2025 Act 15 widened the 4.4%
  // band). Sliding-scale standard deduction (getWisconsinStandardDeduction).
  // $700/person personal exemption (deduction). Retirement exclusion $24k/person
  // age 67+ (Act 15) via wiRetirementExclusion. SS exempt; indexed annually.
  // 2026 thresholds: single 15,110 / 51,950 / 332,720; MFJ 20,150 / 69,260 /
  // 443,630 (MFS half of MFJ; HOH shares single, as before). Each is the 2025
  // figure × 1.0291 — the same single index across all six published numbers,
  // which is how WI indexes and is what corroborates them.
  // Source: https://www.revenue.wi.gov/Pages/FAQS/pcs-taxrates.aspx
  Wisconsin: {
    inflationIndexed: true,
    brackets: {
      single: [
        { min: 0, max: 15110, rate: 0.035 }, { min: 15110, max: 51950, rate: 0.044 },
        { min: 51950, max: 332720, rate: 0.053 }, { min: 332720, max: Infinity, rate: 0.0765 },
      ],
      head_of_household: [
        { min: 0, max: 15110, rate: 0.035 }, { min: 15110, max: 51950, rate: 0.044 },
        { min: 51950, max: 332720, rate: 0.053 }, { min: 332720, max: Infinity, rate: 0.0765 },
      ],
      married_joint: [
        { min: 0, max: 20150, rate: 0.035 }, { min: 20150, max: 69260, rate: 0.044 },
        { min: 69260, max: 443630, rate: 0.053 }, { min: 443630, max: Infinity, rate: 0.0765 },
      ],
      married_separate: [
        { min: 0, max: 10075, rate: 0.035 }, { min: 10075, max: 34630, rate: 0.044 },
        { min: 34630, max: 221815, rate: 0.053 }, { min: 221815, max: Infinity, rate: 0.0765 },
      ],
    },
    stdDeduction: { mode: 'sliding', fn: getWisconsinStandardDeduction },
    exemption: { mode: 'deduction', single: 700, married_separate: 700, married_joint: 1400, head_of_household: 700 },
    federalDeductible: false,
    retirement: { exclusionFn: wiRetirementExclusion },
    recapture: null,
  },

  // ── MAINE ── 3 brackets 5.8/6.75/7.15%. Std deduction = federal std deduction,
  // phased out for high earners (getMaineStandardDeduction). $5,150/person
  // personal exemption (deduction). Pension income deduction up to $48,216/person,
  // SS-reduced and income-phased (maineRetirementExclusion). SS exempt; indexed.
  // Source: https://www.maine.gov/revenue (2025 1040ME instructions).
  Maine: {
    inflationIndexed: true,
    brackets: {
      single: [
        { min: 0, max: 26800, rate: 0.058 }, { min: 26800, max: 63450, rate: 0.0675 },
        { min: 63450, max: Infinity, rate: 0.0715 },
      ],
      married_separate: [
        { min: 0, max: 26800, rate: 0.058 }, { min: 26800, max: 63450, rate: 0.0675 },
        { min: 63450, max: Infinity, rate: 0.0715 },
      ],
      married_joint: [
        { min: 0, max: 53600, rate: 0.058 }, { min: 53600, max: 126900, rate: 0.0675 },
        { min: 126900, max: Infinity, rate: 0.0715 },
      ],
      head_of_household: [
        { min: 0, max: 40200, rate: 0.058 }, { min: 40200, max: 95150, rate: 0.0675 },
        { min: 95150, max: Infinity, rate: 0.0715 },
      ],
    },
    stdDeduction: { mode: 'sliding', fn: getMaineStandardDeduction },
    exemption: { mode: 'deduction', single: 5150, married_separate: 5150, married_joint: 10300, head_of_household: 5150 },
    federalDeductible: false,
    retirement: { exclusionFn: maineRetirementExclusion },
    recapture: null,
  },

  // ── MARYLAND ── 8 base brackets 2%–5.75% + two 2025 high-earner brackets
  // (6.25%, 6.5%). Different upper thresholds by status. NEW 2025 fixed standard
  // deduction ($3,350 single/MFS, $6,700 MFJ/HOH). $3,200/person exemption
  // (phaseout omitted). Pension exclusion (65+, SS-reduced) via mdPensionExclusion.
  // SS exempt. Local county income tax NOT modeled (state only); 2% high-income
  // cap-gains surtax NOT modeled. Brackets statutory (not indexed).
  // Source: https://www.marylandtaxes.gov (FY2026 BRFA / HB352).
  Maryland: {
    inflationIndexed: false,
    brackets: {
      single: [
        { min: 0, max: 1000, rate: 0.02 }, { min: 1000, max: 2000, rate: 0.03 },
        { min: 2000, max: 3000, rate: 0.04 }, { min: 3000, max: 100000, rate: 0.0475 },
        { min: 100000, max: 125000, rate: 0.05 }, { min: 125000, max: 150000, rate: 0.0525 },
        { min: 150000, max: 250000, rate: 0.055 }, { min: 250000, max: 500000, rate: 0.0575 },
        { min: 500000, max: 1000000, rate: 0.0625 }, { min: 1000000, max: Infinity, rate: 0.065 },
      ],
      married_separate: [
        { min: 0, max: 1000, rate: 0.02 }, { min: 1000, max: 2000, rate: 0.03 },
        { min: 2000, max: 3000, rate: 0.04 }, { min: 3000, max: 100000, rate: 0.0475 },
        { min: 100000, max: 125000, rate: 0.05 }, { min: 125000, max: 150000, rate: 0.0525 },
        { min: 150000, max: 250000, rate: 0.055 }, { min: 250000, max: 500000, rate: 0.0575 },
        { min: 500000, max: 1000000, rate: 0.0625 }, { min: 1000000, max: Infinity, rate: 0.065 },
      ],
      married_joint: [
        { min: 0, max: 1000, rate: 0.02 }, { min: 1000, max: 2000, rate: 0.03 },
        { min: 2000, max: 3000, rate: 0.04 }, { min: 3000, max: 150000, rate: 0.0475 },
        { min: 150000, max: 175000, rate: 0.05 }, { min: 175000, max: 225000, rate: 0.0525 },
        { min: 225000, max: 300000, rate: 0.055 }, { min: 300000, max: 600000, rate: 0.0575 },
        { min: 600000, max: 1200000, rate: 0.0625 }, { min: 1200000, max: Infinity, rate: 0.065 },
      ],
      head_of_household: [
        { min: 0, max: 1000, rate: 0.02 }, { min: 1000, max: 2000, rate: 0.03 },
        { min: 2000, max: 3000, rate: 0.04 }, { min: 3000, max: 150000, rate: 0.0475 },
        { min: 150000, max: 175000, rate: 0.05 }, { min: 175000, max: 225000, rate: 0.0525 },
        { min: 225000, max: 300000, rate: 0.055 }, { min: 300000, max: 600000, rate: 0.0575 },
        { min: 600000, max: 1200000, rate: 0.0625 }, { min: 1200000, max: Infinity, rate: 0.065 },
      ],
    },
    stdDeduction: { mode: 'fixed', single: 3350, married_separate: 3350, married_joint: 6700, head_of_household: 6700 },
    exemption: { mode: 'deduction', single: 3200, married_separate: 3200, married_joint: 6400, head_of_household: 3200 },
    federalDeductible: false,
    retirement: { exclusionFn: mdPensionExclusion },
    recapture: null,
  },

  // ── DISTRICT OF COLUMBIA ── 7 brackets 4%–10.75%, SAME for all filing statuses
  // (unchanged since 2022, not indexed). Std deduction = federal std deduction.
  // $1,675/person personal exemption (deduction). SS exempt; no local tax.
  // Source: https://otr.cfo.dc.gov/page/dc-individual-and-fiduciary-income-tax-rates
  'District of Columbia': {
    inflationIndexed: false,
    brackets: {
      single: [
        { min: 0, max: 10000, rate: 0.04 }, { min: 10000, max: 40000, rate: 0.06 },
        { min: 40000, max: 60000, rate: 0.065 }, { min: 60000, max: 250000, rate: 0.085 },
        { min: 250000, max: 500000, rate: 0.0925 }, { min: 500000, max: 1000000, rate: 0.0975 },
        { min: 1000000, max: Infinity, rate: 0.1075 },
      ],
      married_separate: [
        { min: 0, max: 10000, rate: 0.04 }, { min: 10000, max: 40000, rate: 0.06 },
        { min: 40000, max: 60000, rate: 0.065 }, { min: 60000, max: 250000, rate: 0.085 },
        { min: 250000, max: 500000, rate: 0.0925 }, { min: 500000, max: 1000000, rate: 0.0975 },
        { min: 1000000, max: Infinity, rate: 0.1075 },
      ],
      married_joint: [
        { min: 0, max: 10000, rate: 0.04 }, { min: 10000, max: 40000, rate: 0.06 },
        { min: 40000, max: 60000, rate: 0.065 }, { min: 60000, max: 250000, rate: 0.085 },
        { min: 250000, max: 500000, rate: 0.0925 }, { min: 500000, max: 1000000, rate: 0.0975 },
        { min: 1000000, max: Infinity, rate: 0.1075 },
      ],
      head_of_household: [
        { min: 0, max: 10000, rate: 0.04 }, { min: 10000, max: 40000, rate: 0.06 },
        { min: 40000, max: 60000, rate: 0.065 }, { min: 60000, max: 250000, rate: 0.085 },
        { min: 250000, max: 500000, rate: 0.0925 }, { min: 500000, max: 1000000, rate: 0.0975 },
        { min: 1000000, max: Infinity, rate: 0.1075 },
      ],
    },
    stdDeduction: { mode: 'federal_taxable' },
    exemption: { mode: 'deduction', single: 1675, married_separate: 1675, married_joint: 3350, head_of_household: 1675 },
    federalDeductible: false,
    retirement: {},
    recapture: null,
  },

  // ── DELAWARE ── 6 brackets 2.2%–6.6% (first $2,000 untaxed), SAME for all
  // statuses, not indexed. Fixed std deduction ($3,250 single/HOH, $6,500 MFJ).
  // $110/person personal CREDIT. Pension exclusion (60+ $12,500/person, else
  // $2,000) via deRetirementExclusion; the $2,500 age-65 additional std deduction
  // via over65Exclusion. SS exempt. Source: 30 Del. C. ch. 11.
  Delaware: {
    inflationIndexed: false,
    brackets: {
      single: [
        { min: 0, max: 2000, rate: 0 }, { min: 2000, max: 5000, rate: 0.022 },
        { min: 5000, max: 10000, rate: 0.039 }, { min: 10000, max: 20000, rate: 0.048 },
        { min: 20000, max: 25000, rate: 0.052 }, { min: 25000, max: 60000, rate: 0.0555 },
        { min: 60000, max: Infinity, rate: 0.066 },
      ],
      married_separate: [
        { min: 0, max: 2000, rate: 0 }, { min: 2000, max: 5000, rate: 0.022 },
        { min: 5000, max: 10000, rate: 0.039 }, { min: 10000, max: 20000, rate: 0.048 },
        { min: 20000, max: 25000, rate: 0.052 }, { min: 25000, max: 60000, rate: 0.0555 },
        { min: 60000, max: Infinity, rate: 0.066 },
      ],
      married_joint: [
        { min: 0, max: 2000, rate: 0 }, { min: 2000, max: 5000, rate: 0.022 },
        { min: 5000, max: 10000, rate: 0.039 }, { min: 10000, max: 20000, rate: 0.048 },
        { min: 20000, max: 25000, rate: 0.052 }, { min: 25000, max: 60000, rate: 0.0555 },
        { min: 60000, max: Infinity, rate: 0.066 },
      ],
      head_of_household: [
        { min: 0, max: 2000, rate: 0 }, { min: 2000, max: 5000, rate: 0.022 },
        { min: 5000, max: 10000, rate: 0.039 }, { min: 10000, max: 20000, rate: 0.048 },
        { min: 20000, max: 25000, rate: 0.052 }, { min: 25000, max: 60000, rate: 0.0555 },
        { min: 60000, max: Infinity, rate: 0.066 },
      ],
    },
    stdDeduction: { mode: 'fixed', single: 3250, married_separate: 3250, married_joint: 6500, head_of_household: 3250 },
    exemption: { mode: 'credit', single: 110, married_separate: 110, married_joint: 220, head_of_household: 110 },
    federalDeductible: false,
    retirement: { exclusionFn: deRetirementExclusion, over65Exclusion: 2500, over65Age: 65 },
    recapture: null,
  },

  // ── RHODE ISLAND ── 3 brackets 3.75/4.75/5.99% (indexed annually). Fixed std
  // deduction ($10,900 single/MFS, $21,800 MFJ, $16,350 HOH; high-income phaseout
  // omitted). $5,100/person exemption (phaseout omitted). RI TAXES SS (binary).
  // Pension/annuity modification (FRA + income-limited) via riRetirementExclusion.
  // Source: https://tax.ri.gov (2025 Tax Rate & Worksheets).
  'Rhode Island': {
    inflationIndexed: true,
    brackets: {
      single: [
        { min: 0, max: 79900, rate: 0.0375 }, { min: 79900, max: 181650, rate: 0.0475 },
        { min: 181650, max: Infinity, rate: 0.0599 },
      ],
      married_separate: [
        { min: 0, max: 79900, rate: 0.0375 }, { min: 79900, max: 181650, rate: 0.0475 },
        { min: 181650, max: Infinity, rate: 0.0599 },
      ],
      married_joint: [
        { min: 0, max: 79900, rate: 0.0375 }, { min: 79900, max: 181650, rate: 0.0475 },
        { min: 181650, max: Infinity, rate: 0.0599 },
      ],
      head_of_household: [
        { min: 0, max: 79900, rate: 0.0375 }, { min: 79900, max: 181650, rate: 0.0475 },
        { min: 181650, max: Infinity, rate: 0.0599 },
      ],
    },
    stdDeduction: { mode: 'fixed', single: 10900, married_separate: 10900, married_joint: 21800, head_of_household: 16350 },
    exemption: { mode: 'deduction', single: 5100, married_separate: 5100, married_joint: 10200, head_of_household: 5100 },
    federalDeductible: false,
    retirement: { exclusionFn: riRetirementExclusion },
    recapture: null,
  },

  // ── ARKANSAS ── condensed schedule. Top rate 3.7% for 2026: cut from 3.9% in
  // the May 2026 extraordinary session (HB 1001 / SB 1, signed May 6, 2026),
  // RETROACTIVE to January 1, 2026. Sources: Arkansas House and Senate releases,
  // Arkansas Advocate, NTU, Thomson Reuters. Tables printed before May still show
  // 3.9%. Note the AR quirk: a 4.0% middle bracket above the bottom one. Brackets
  // do NOT vary by filing status. $29/person personal tax CREDIT. SS exempt.
  // STILL TO VERIFY: the bracket thresholds and whether the 4% middle bracket
  // changed — the sources confirm the top rate but describe the schedule
  // inconsistently. The middle bracket is ~$4,400 wide, so at most ~$13/yr.
  'Arkansas': {
    inflationIndexed: true,
    brackets: {
      single: [{ min: 0, max: 4500, rate: 0.02 }, { min: 4500, max: 8900, rate: 0.04 }, { min: 8900, max: Infinity, rate: 0.037 }],
      married_separate: [{ min: 0, max: 4500, rate: 0.02 }, { min: 4500, max: 8900, rate: 0.04 }, { min: 8900, max: Infinity, rate: 0.037 }],
      married_joint: [{ min: 0, max: 4500, rate: 0.02 }, { min: 4500, max: 8900, rate: 0.04 }, { min: 8900, max: Infinity, rate: 0.037 }],
      head_of_household: [{ min: 0, max: 4500, rate: 0.02 }, { min: 4500, max: 8900, rate: 0.04 }, { min: 8900, max: Infinity, rate: 0.037 }],
    },
    stdDeduction: { mode: 'fixed', single: 2400, married_separate: 2400, married_joint: 4800, head_of_household: 2400 },
    exemption: { mode: 'credit', single: 29, married_separate: 29, married_joint: 58, head_of_household: 29 },
    federalDeductible: false,
    retirement: { exclusionFn: arRetirementExclusion },
    recapture: null,
  },

  // ── KANSAS ── two brackets (5.2% / 5.58%) per 2024 reform (SB 1). $9,160
  // personal exemption per filer (deduction mode). SS fully exempt 2024+.
  // KS taxes private pensions / IRA / 401k (only KPERS exempt) → no broad
  // retirement exclusion modeled. 2026 confirmed: 5.2% / 5.58% at $23,000 /
  // $46,000 — KDOR announced no SB 269 trigger cut for 2026 (revenue test not
  // met). Open point: those thresholds have not moved since 2024, which says the
  // brackets are not indexed, while this config indexes everything (brackets,
  // deduction, exemption share one flag). Over a long projection that slowly
  // widens the 5.2% band; the effect is ~0.38% of the drift, tens of dollars.
  'Kansas': {
    inflationIndexed: true,
    brackets: {
      single: [{ min: 0, max: 23000, rate: 0.052 }, { min: 23000, max: Infinity, rate: 0.0558 }],
      married_separate: [{ min: 0, max: 23000, rate: 0.052 }, { min: 23000, max: Infinity, rate: 0.0558 }],
      married_joint: [{ min: 0, max: 46000, rate: 0.052 }, { min: 46000, max: Infinity, rate: 0.0558 }],
      head_of_household: [{ min: 0, max: 23000, rate: 0.052 }, { min: 23000, max: Infinity, rate: 0.0558 }],
    },
    stdDeduction: { mode: 'fixed', single: 3605, married_separate: 4120, married_joint: 8240, head_of_household: 6180 },
    exemption: { mode: 'deduction', single: 9160, married_separate: 9160, married_joint: 18320, head_of_household: 9160 },
    federalDeductible: false,
    retirement: {},
    recapture: null,
  },

  // ── NEBRASKA ── 2026 base year: top marginal 4.55% (LB754 schedule; the
  // further 2027 cut to 3.99% is NOT applied). Lower brackets kept. $157/person
  // personal-exemption CREDIT. SS fully exempt 2025+. NE taxes IRA/401k/pensions
  // → no broad exclusion. 2026 rates confirmed (2.46 / 3.51 / 4.55%, LB 754).
  // STILL TO VERIFY: one secondary source gives 2026 thresholds of $4,130 /
  // $24,760 single and a $8,850 standard deduction, but reports MFJ two different
  // ways ($49,520 and $49,530); not changed on one source. Worth ~$75/yr at most.
  // The scheduled 2027 cut to 3.99% is not applied.
  'Nebraska': {
    inflationIndexed: true,
    brackets: {
      single: [{ min: 0, max: 3700, rate: 0.0246 }, { min: 3700, max: 22170, rate: 0.0351 }, { min: 22170, max: 35730, rate: 0.0455 }, { min: 35730, max: Infinity, rate: 0.0455 }],
      married_separate: [{ min: 0, max: 3695, rate: 0.0246 }, { min: 3695, max: 22175, rate: 0.0351 }, { min: 22175, max: 35730, rate: 0.0455 }, { min: 35730, max: Infinity, rate: 0.0455 }],
      married_joint: [{ min: 0, max: 7390, rate: 0.0246 }, { min: 7390, max: 44350, rate: 0.0351 }, { min: 44350, max: 71460, rate: 0.0455 }, { min: 71460, max: Infinity, rate: 0.0455 }],
      head_of_household: [{ min: 0, max: 6900, rate: 0.0246 }, { min: 6900, max: 35480, rate: 0.0351 }, { min: 35480, max: 53120, rate: 0.0455 }, { min: 53120, max: Infinity, rate: 0.0455 }],
    },
    stdDeduction: { mode: 'fixed', single: 7900, married_separate: 7900, married_joint: 15800, head_of_household: 11600 },
    exemption: { mode: 'credit', single: 157, married_separate: 157, married_joint: 314, head_of_household: 157 },
    federalDeductible: false,
    retirement: {},
    recapture: null,
  },

  // ── NEW MEXICO ── taxes SS (binary STATES_THAT_TAX_SS, with statutory low-
  // income SS exemption not modeled). Starts from federal taxable income →
  // federal std deduction subtracted. No separate personal exemption (NM low-
  // income comprehensive exemption omitted).
  // Brackets: HB 252 (Laws 2024, ch. 67), effective tax year 2025 — six rates,
  // 1.5 / 3.2 / 4.3 / 4.7 / 4.9 / 5.9%, replacing 1.7 / 3.2 / 4.7 / 4.9 / 5.9%
  // with a new 4.3% band ($16,500–$33,500 single, $25,000–$50,000 MFJ). The old
  // table was still here. Sources: nmlegis.gov HB 252 (bill and FIR), REDW.
  // STILL TO VERIFY: the 4.7%→4.9% boundary ($66,500 single / $100,000 MFJ) is
  // from the enacted schedule as recalled, not confirmed by a source reached from
  // here; every other threshold and rate is. At most ~$40/yr if it is off.
  // NOT inflation-indexed: NM brackets are statutory. The old thresholds stood
  // unchanged from 2005 until HB 252 — impossible had they been indexed — so the
  // `true` this carried was indexing them forward, widening them every year.
  // MFS is half of MFJ; HOH uses the MFJ schedule, as before.
  'New Mexico': {
    inflationIndexed: false,
    brackets: {
      single: [{ min: 0, max: 5500, rate: 0.015 }, { min: 5500, max: 16500, rate: 0.032 }, { min: 16500, max: 33500, rate: 0.043 }, { min: 33500, max: 66500, rate: 0.047 }, { min: 66500, max: 210000, rate: 0.049 }, { min: 210000, max: Infinity, rate: 0.059 }],
      married_separate: [{ min: 0, max: 4000, rate: 0.015 }, { min: 4000, max: 12500, rate: 0.032 }, { min: 12500, max: 25000, rate: 0.043 }, { min: 25000, max: 50000, rate: 0.047 }, { min: 50000, max: 157500, rate: 0.049 }, { min: 157500, max: Infinity, rate: 0.059 }],
      married_joint: [{ min: 0, max: 8000, rate: 0.015 }, { min: 8000, max: 25000, rate: 0.032 }, { min: 25000, max: 50000, rate: 0.043 }, { min: 50000, max: 100000, rate: 0.047 }, { min: 100000, max: 315000, rate: 0.049 }, { min: 315000, max: Infinity, rate: 0.059 }],
      head_of_household: [{ min: 0, max: 8000, rate: 0.015 }, { min: 8000, max: 25000, rate: 0.032 }, { min: 25000, max: 50000, rate: 0.043 }, { min: 50000, max: 100000, rate: 0.047 }, { min: 100000, max: 315000, rate: 0.049 }, { min: 315000, max: Infinity, rate: 0.059 }],
    },
    stdDeduction: { mode: 'federal_taxable' },
    exemption: { mode: 'none' },
    federalDeductible: false,
    retirement: {},
    recapture: null,
  },

  // ── NORTH DAKOTA ── 2023 reform: zero-rate bottom bracket, then 1.95% / 2.50%.
  // Starts from federal taxable income → federal std deduction subtracted. No
  // separate exemption. SS exempt.
  // STILL TO VERIFY: these thresholds are the 2023 figures. Secondary sources give
  // a 2026 top threshold of $250,400 single / $304,850 MFJ (and $244,825 /
  // $298,075, apparently 2025), but none gave the whole schedule or where the 0%
  // band ends, so nothing was changed. The effect is a few hundred dollars at
  // most — the whole schedule tops out at 2.5%.
  'North Dakota': {
    inflationIndexed: true,
    brackets: {
      single: [{ min: 0, max: 44725, rate: 0 }, { min: 44725, max: 225975, rate: 0.0195 }, { min: 225975, max: Infinity, rate: 0.025 }],
      married_separate: [{ min: 0, max: 37375, rate: 0 }, { min: 37375, max: 137550, rate: 0.0195 }, { min: 137550, max: Infinity, rate: 0.025 }],
      married_joint: [{ min: 0, max: 74750, rate: 0 }, { min: 74750, max: 275100, rate: 0.0195 }, { min: 275100, max: Infinity, rate: 0.025 }],
      head_of_household: [{ min: 0, max: 59950, rate: 0 }, { min: 59950, max: 250500, rate: 0.0195 }, { min: 250500, max: Infinity, rate: 0.025 }],
    },
    stdDeduction: { mode: 'federal_taxable' },
    exemption: { mode: 'none' },
    federalDeductible: false,
    retirement: {},
    recapture: null,
  },

  // ── OKLAHOMA ── HB 2764 (2025), effective tax year 2026: six brackets folded
  // into three and the top rate cut from 4.75% to 4.5%. The first $3,750 single /
  // $7,500 MFJ & HOH of taxable income is now taxed at 0%, then 2.5% / 3.5% /
  // 4.5%. NOT inflation-indexed. (The law allows further 0.25-point cuts on a
  // revenue trigger; none is applied here.) $1,000/person personal exemption
  // (deduction). $10,000/person retirement-income exclusion (exclusionFn). SS
  // exempt. Sources: Oklahoma Tax Commission "Summary of 2025 Tax Legislation"
  // and 2026 withholding tables (Packet OW-2, rev. 11-2025); OK Senate release.
  'Oklahoma': {
    inflationIndexed: false,
    brackets: {
      single: [{ min: 0, max: 3750, rate: 0 }, { min: 3750, max: 4900, rate: 0.025 }, { min: 4900, max: 7200, rate: 0.035 }, { min: 7200, max: Infinity, rate: 0.045 }],
      married_separate: [{ min: 0, max: 3750, rate: 0 }, { min: 3750, max: 4900, rate: 0.025 }, { min: 4900, max: 7200, rate: 0.035 }, { min: 7200, max: Infinity, rate: 0.045 }],
      married_joint: [{ min: 0, max: 7500, rate: 0 }, { min: 7500, max: 9800, rate: 0.025 }, { min: 9800, max: 14400, rate: 0.035 }, { min: 14400, max: Infinity, rate: 0.045 }],
      head_of_household: [{ min: 0, max: 7500, rate: 0 }, { min: 7500, max: 9800, rate: 0.025 }, { min: 9800, max: 14400, rate: 0.035 }, { min: 14400, max: Infinity, rate: 0.045 }],
    },
    stdDeduction: { mode: 'fixed', single: 6350, married_separate: 6350, married_joint: 12700, head_of_household: 9350 },
    exemption: { mode: 'deduction', single: 1000, married_separate: 1000, married_joint: 2000, head_of_household: 1000 },
    federalDeductible: false,
    retirement: { exclusionFn: okRetirementExclusion },
    recapture: null,
  },

  // ── SOUTH CAROLINA ── H.4216 (Act 110), tax year 2026: two rates — 1.99% below
  // $30,000 and 5.21% from $30,000 (the statute's "5.21% minus $966" is the same
  // schedule: 30,000 × (5.21% − 1.99%) = 966). Replaced 0% / 3% / 6.0% on federal
  // taxable income. Brackets do NOT vary by filing status and are indexed
  // (§12-6-520). Deduction is the SCIAD (getSouthCarolinaSCIAD), no longer the
  // federal standard deduction. SS exempt.
  // STILL TO VERIFY: whether H.4216 changed the retirement-income and age-65
  // deductions. scRetirementExclusion models $10k under 65 / $15k at 65+ per
  // person; pre-reform law was $3,000 under 65 and $10,000 at 65+, plus a
  // separate $15,000 age-65 deduction — none of which the H.4216 sources found
  // address. Left as it was rather than changed on a guess.
  'South Carolina': {
    inflationIndexed: true,
    brackets: {
      single: [{ min: 0, max: 30000, rate: 0.0199 }, { min: 30000, max: Infinity, rate: 0.0521 }],
      married_separate: [{ min: 0, max: 30000, rate: 0.0199 }, { min: 30000, max: Infinity, rate: 0.0521 }],
      married_joint: [{ min: 0, max: 30000, rate: 0.0199 }, { min: 30000, max: Infinity, rate: 0.0521 }],
      head_of_household: [{ min: 0, max: 30000, rate: 0.0199 }, { min: 30000, max: Infinity, rate: 0.0521 }],
    },
    stdDeduction: { mode: 'sliding', fn: getSouthCarolinaSCIAD },
    exemption: { mode: 'none' },
    federalDeductible: false,
    retirement: { exclusionFn: scRetirementExclusion },
    recapture: null,
  },

  // ── VERMONT ── taxes SS (binary; statutory income-based SS exclusion not
  // modeled). Own std deduction + $4,850/person personal exemption (deduction).
  // No broad pension exclusion.
  // STILL TO VERIFY: these are the 2024 thresholds. One source citing Vermont's
  // own 2026 rate schedule gives $49,400 / $119,700 / $249,700 single; another
  // repeats these 2024 figures as 2026 (and doubles them for MFJ, which VT does
  // not do); 2026 bill drafts also appeared. Conflicting, so not changed. If the
  // first is right, the 2024 thresholds overstate VT tax by up to ~$450/yr.
  'Vermont': {
    inflationIndexed: true,
    brackets: {
      single: [{ min: 0, max: 45400, rate: 0.0335 }, { min: 45400, max: 110050, rate: 0.066 }, { min: 110050, max: 229550, rate: 0.076 }, { min: 229550, max: Infinity, rate: 0.0875 }],
      married_separate: [{ min: 0, max: 37925, rate: 0.0335 }, { min: 37925, max: 91700, rate: 0.066 }, { min: 91700, max: 139725, rate: 0.076 }, { min: 139725, max: Infinity, rate: 0.0875 }],
      married_joint: [{ min: 0, max: 75850, rate: 0.0335 }, { min: 75850, max: 183400, rate: 0.066 }, { min: 183400, max: 279450, rate: 0.076 }, { min: 279450, max: Infinity, rate: 0.0875 }],
      head_of_household: [{ min: 0, max: 60850, rate: 0.0335 }, { min: 60850, max: 157150, rate: 0.066 }, { min: 157150, max: 254500, rate: 0.076 }, { min: 254500, max: Infinity, rate: 0.0875 }],
    },
    stdDeduction: { mode: 'fixed', single: 7000, married_separate: 7025, married_joint: 14050, head_of_household: 10500 },
    exemption: { mode: 'deduction', single: 4850, married_separate: 4850, married_joint: 9700, head_of_household: 4850 },
    federalDeductible: false,
    retirement: {},
    recapture: null,
  },

  // ── WEST VIRGINIA ── SS FULLY exempt for 2026 (phase-out complete) → removed
  // from STATES_THAT_TAX_SS. No standard deduction; starts from federal AGI.
  // $2,000/person personal exemption (deduction). $8,000 senior income
  // modification (over-65). Single & MFJ share the schedule; MFS is halved.
  // NOT inflation-indexed (fixed statutory brackets).
  // 2026 rates: a further 5% across-the-board cut, codified at W. Va. Code
  // §11-21-4j and retroactive to January 1, 2026 — 2.11 / 2.81 / 3.16 / 4.22 /
  // 4.58%, same thresholds. Sources: WV Tax Division "2026 Income Tax Rate Cut";
  // Thomson Reuters. Cross-check: each is 95% of the 2025 rate, which also showed
  // the old table's fourth rate was mistyped — 2025 was 4.44%, not 4.4%
  // (4.44 × 0.95 = 4.22; 4.40 × 0.95 = 4.18).
  'West Virginia': {
    inflationIndexed: false,
    brackets: {
      single: [{ min: 0, max: 10000, rate: 0.0211 }, { min: 10000, max: 25000, rate: 0.0281 }, { min: 25000, max: 40000, rate: 0.0316 }, { min: 40000, max: 60000, rate: 0.0422 }, { min: 60000, max: Infinity, rate: 0.0458 }],
      married_separate: [{ min: 0, max: 5000, rate: 0.0211 }, { min: 5000, max: 12500, rate: 0.0281 }, { min: 12500, max: 20000, rate: 0.0316 }, { min: 20000, max: 30000, rate: 0.0422 }, { min: 30000, max: Infinity, rate: 0.0458 }],
      married_joint: [{ min: 0, max: 10000, rate: 0.0211 }, { min: 10000, max: 25000, rate: 0.0281 }, { min: 25000, max: 40000, rate: 0.0316 }, { min: 40000, max: 60000, rate: 0.0422 }, { min: 60000, max: Infinity, rate: 0.0458 }],
      head_of_household: [{ min: 0, max: 10000, rate: 0.0211 }, { min: 10000, max: 25000, rate: 0.0281 }, { min: 25000, max: 40000, rate: 0.0316 }, { min: 40000, max: 60000, rate: 0.0422 }, { min: 60000, max: Infinity, rate: 0.0458 }],
    },
    stdDeduction: { mode: 'none' },
    exemption: { mode: 'deduction', single: 2000, married_separate: 2000, married_joint: 4000, head_of_household: 2000 },
    federalDeductible: false,
    retirement: { over65Exclusion: 8000, over65Age: 65 },
    recapture: null,
  },
};

// Generic progressive state tax calculator. Signature mirrors calculateStateTax
// so the dispatcher can forward arguments unchanged.
//   extraParams: { federalTaxPaid, primaryAge, spouseAge, qualifiedRetirementWithdrawals }
const calculateStateTaxProgressive = (grossIncome, state, filingStatus, yearsFromNow = 0, inflationRate = 0.03, taxableSS = 0, retirementIncome = 0, extraParams = {}) => {
  const config = STATE_TAX_CONFIG[state];
  if (!config) return 0;
  if (grossIncome <= 0) return 0;

  const inf = config.inflationIndexed ? indexTo(1, yearsFromNow, inflationRate) : 1;
  const r = config.retirement || {};

  let agi = grossIncome;

  // Social Security exclusion (binary — most states exempt SS entirely).
  if (!STATES_THAT_TAX_SS.has(state)) agi -= taxableSS;

  // Pension / defined-benefit exclusion.
  if (r.pensionExempt) agi -= retirementIncome;

  // Broad qualified-distribution exclusion (401k/IRA/RMD) for states that exempt all.
  if (r.qualifiedExempt) agi -= (extraParams.qualifiedRetirementWithdrawals || 0);

  // Custom income-phased retirement exclusion (e.g. NJ pension exclusion with
  // total-income tiers + per-status caps; NY $20k private exclusion). The fn
  // returns the dollar amount to exclude from state AGI.
  if (typeof r.exclusionFn === 'function') {
    const excluded = r.exclusionFn({
      grossIncome, retirementIncome,
      qualifiedWithdrawals: extraParams.qualifiedRetirementWithdrawals || 0,
      taxableSS, filingStatus,
      // Total benefits received, taxable or not. Maryland and Maine reduce their
      // pension caps by ALL Social Security; the taxable slice (≤85%) understated
      // the reduction. Callers that cannot supply it fall back to taxable SS,
      // which is what every function received before.
      totalSS: Number.isFinite(extraParams.totalSS) ? extraParams.totalSS : taxableSS,
      primaryAge: extraParams.primaryAge || 0,
      spouseAge: extraParams.spouseAge || 0,
      agi, inf,
    });
    agi -= Math.min(Math.max(0, excluded), Math.max(0, agi));
  }

  // Over-65 retirement income exclusion (per person; spouse counts only when MFJ).
  if (r.over65Exclusion) {
    const over65Age = r.over65Age || 65;
    const primaryAge = extraParams.primaryAge || 0;
    const spouseAge = extraParams.spouseAge || 0;
    let exclusion = 0;
    if (primaryAge >= over65Age) exclusion += r.over65Exclusion;
    if (filingStatus === 'married_joint' && spouseAge >= over65Age) exclusion += r.over65Exclusion;
    agi -= Math.min(exclusion, Math.max(0, agi));
  }

  agi = Math.max(0, agi);
  const stateAGI = agi; // after the state's exclusions, before any federal-tax deduction

  // Federal income tax deductibility (AL full; MO/MT/OR capped). Creates a
  // circular dependency resolved by the projection solver passing federalTaxPaid.
  if (config.federalDeductible) {
    const fed = extraParams.federalTaxPaid !== undefined
      ? extraParams.federalTaxPaid
      : calculateFederalTax(grossIncome, filingStatus, yearsFromNow, inflationRate);
    let deductibleFed = fed;
    if (typeof config.federalDeductible === 'function') {
      // Bespoke rule (e.g. OR: capped + AGI-phased). Receives running AGI as a
      // federal-AGI proxy (SS already removed for states that exempt it).
      deductibleFed = config.federalDeductible(fed, agi, filingStatus, inf);
    } else if (typeof config.federalDeductible === 'object' && config.federalDeductible.cap) {
      const cap = config.federalDeductible.cap[filingStatus] ?? config.federalDeductible.cap.single ?? Infinity;
      deductibleFed = Math.min(fed, cap * inf);
    }
    agi = Math.max(0, agi - deductibleFed);
  }

  // Standard deduction.
  // `agi` here is after the state's own exclusions. A deduction that phases out
  // on FEDERAL AGI (South Carolina's SCIAD) needs the pre-exclusion figure, so it
  // is passed alongside; the other sliding functions ignore it.
  const stdDed = resolveStateStdDeduction(config.stdDeduction, agi, filingStatus, inf,
    { federalAGI: grossIncome, stateAGI, yearsFromNow, inflationRate });

  // Personal exemption taken as a deduction (vs. credit-mode handled after brackets).
  let exemptionDeduction = 0;
  const ex = config.exemption;
  if (ex && ex.mode === 'deduction') {
    exemptionDeduction = (ex[filingStatus] ?? ex.single ?? 0) * inf;
  }

  const taxableIncome = Math.max(0, agi - stdDed - exemptionDeduction);
  // A caller that shows the figure (the year's Tax Snapshot) asks for it, so
  // what is shown is what was taxed.
  if (extraParams.detail) extraParams.detail.taxableIncome = taxableIncome;

  const brackets = config.brackets[filingStatus] || config.brackets.single;
  let tax = applyStateBrackets(taxableIncome, brackets, inf);

  // Personal exemption taken as a tax credit (CA, OR, DE, AR, NE).
  if (ex && ex.mode === 'credit') {
    const credit = (ex[filingStatus] ?? ex.single ?? 0) * inf;
    tax = Math.max(0, tax - credit);
  }

  // Benefit/bracket recapture override (CT add-back, NY top-rate-on-all).
  if (typeof config.recapture === 'function') {
    tax = config.recapture(tax, taxableIncome, agi, filingStatus, inf, brackets);
  }

  return Math.max(0, tax);
};

// Backward-compatible Alabama wrapper — delegates to the generic engine using the
// Alabama config. Kept so existing callers/tests that import calculateAlabamaTax
// continue to work unchanged.
//   isGovernmentPension=false → pension is NOT exempted (pass retirementIncome as 0).
const calculateAlabamaTax = (grossIncome, federalTaxPaid, filingStatus, taxableSS = 0, retirementIncome = 0, primaryAge = 0, spouseAge = 0, isGovernmentPension = true) => {
  return calculateStateTaxProgressive(
    grossIncome, 'Alabama', filingStatus, 0, 0, taxableSS,
    isGovernmentPension ? retirementIncome : 0,
    { federalTaxPaid, primaryAge, spouseAge }
  );
};


// FICA / payroll tax constants (2025/2026)
// Social Security: 6.2% employee + 6.2% employer (we model employee share only)
// Medicare: 1.45% + 0.9% Additional Medicare Tax above threshold
const FICA_SS_RATE = 0.062;
const FICA_SS_WAGE_BASE_2025 = 184500; // 2026 wage base (SSA); inflation-indexed below. Name kept for stability; value is 2026.
const FICA_MEDICARE_RATE = 0.0145;
const FICA_ADDITIONAL_MEDICARE_RATE = 0.009;
const FICA_ADDITIONAL_MEDICARE_THRESHOLD = {
  single: 200000,
  married_joint: 250000,
  married_separate: 125000,
  head_of_household: 200000
};

// Calculate employee FICA taxes on earned income
const calculateFICA = (earnedIncome, filingStatus, yearsFromNow = 0, inflationRate = 0.03) => {
  if (earnedIncome <= 0) return { socialSecurity: 0, medicare: 0, total: 0 };
  
  // The wage base for the year (it follows average wages, not prices).
  const wb = publishedFor('wageBase', yearsFromNow, inflationRate);
  const wageBase = wb.table * wb.factor;
  
  // Social Security tax (capped at wage base)
  const ssTax = Math.min(earnedIncome, wageBase) * FICA_SS_RATE;
  
  // Medicare tax (no cap) + Additional Medicare Tax for high earners.
  // NOTE: the Additional Medicare Tax threshold ($200k single / $250k MFJ) is fixed by
  // statute and is NOT inflation-indexed, so it is applied as-is (no inflationFactor).
  const threshold = FICA_ADDITIONAL_MEDICARE_THRESHOLD[filingStatus] || FICA_ADDITIONAL_MEDICARE_THRESHOLD.married_joint;
  let medicareTax = earnedIncome * FICA_MEDICARE_RATE;
  if (earnedIncome > threshold) {
    medicareTax += (earnedIncome - threshold) * FICA_ADDITIONAL_MEDICARE_RATE;
  }
  
  return {
    socialSecurity: ssTax,
    medicare: medicareTax,
    total: ssTax + medicareTax
  };
};

// IRS Uniform Lifetime Table (updated per IRS Publication 590-B)
// MORTALITY TABLE -- CDC/NCHS National Vital Statistics Reports vol. 74 no. 2,
// Table 1: life table for the TOTAL population, United States, 2022. qx is the
// probability of dying between age x and x+1.
//
// Total-population (unisex) rates are used because the app does not ask anyone
// their sex, and inventing a field to collect it in order to run a simulation
// would be a poor trade. Real male/female life expectancy at 65 differs by
// roughly three years, so a single plan should be read as the household average.
//
// Two extraction details that materially affect the tail:
//   - the CDC final row is "100 and over", an OPEN interval carrying a synthetic
//     qx of 1 rather than a real one-year rate. Taken literally it truncates the
//     hazard and cost 0.30 years of life expectancy at age 95, so it is discarded.
//   - the table is extended to 115 with a Gompertz fit (log qx is near-linear in
//     age) over ages 79-99, reaching certainty at 115.
// Reconstructing ex from these rates reproduces the published life expectancy
// column within 0.06 years from age 50 through 95; that check is a test.
const MORTALITY_MIN_AGE = 50;
const MORTALITY_QX = '0.004515,0.004833,0.005204,0.005647,0.006162,0.006709,0.007285,0.007930,0.008641,0.009392,0.010173,0.010960,0.011741,0.012524,0.013340,0.014218,0.015280,0.016329,0.017524,0.018824,0.020179,0.021711,0.023521,0.025618,0.028122,0.030467,0.034339,0.037380,0.041500,0.045247,0.050833,0.056254,0.062471,0.069526,0.076869,0.086054,0.094545,0.106195,0.118983,0.132946,0.148104,0.164457,0.181983,0.200630,0.220320,0.240942,0.262361,0.284411,0.306908,0.329650,0.394361,0.436526,0.483199,0.534862,0.592048,0.655349,0.725418,0.802979,0.888833,0.983865,1.000000,1.000000,1.000000,1.000000,1.000000,1.000000';

// Parsed once, not on every lookup — Monte Carlo calls this millions of times.
const MORTALITY_QX_ARR = MORTALITY_QX.split(',').map(Number);

// Probability of dying between `age` and age+1. Below the table everyone
// survives (nobody runs a retirement projection from 30), above it nobody does.
const mortalityQx = (age) => {
  if (age < MORTALITY_MIN_AGE) return 0;
  const q = MORTALITY_QX_ARR[age - MORTALITY_MIN_AGE];
  return q === undefined ? 1 : q;
};

// Mean remaining years for someone alive at `age`, computed from the hazard.
// Deaths are credited half a year, matching the convention the published ex
// column uses — which is what lets the reconstruction be checked against it.
const lifeExpectancyAt = (age) => {
  let alive = 1, total = 0;
  for (let a = Math.max(age, MORTALITY_MIN_AGE); ; a++) {
    const p = mortalityQx(a);
    total += alive * (1 - p) + alive * p * 0.5;
    alive *= (1 - p);
    if (alive < 1e-12 || a > 200) break;
  }
  return total;
};

// Draw an age at death for someone alive at `currentAge`.
//
// `shiftYears` slides the whole distribution so a plan's own life-expectancy
// input still sets the central tendency. Someone who enters 95 on the strength
// of family history should not have every simulation quietly re-centre on the
// national average of ~83 — but they should still get the SHAPE of real
// mortality around it, which is the entire point of sampling rather than
// assuming. The shape is population data; the level is the user's judgement.
const sampleAgeAtDeath = (currentAge, rand, shiftYears = 0) => {
  const start = Math.max(Math.floor(currentAge), MORTALITY_MIN_AGE);
  for (let a = start; a <= 200; a++) {
    if (rand() < mortalityQx(a)) {
      return Math.max(Math.floor(currentAge) + 1, a + Math.round(shiftYears));
    }
  }
  return Math.max(Math.floor(currentAge) + 1, 200 + Math.round(shiftYears));
};

// ── ANNUITY PRICING (representative) ────────────────────────────────────────
// What a single-premium annuity pays per dollar of premium, from this app's
// own mortality table. Three parameters stand in for an insurer's pricing:
// a pricing rate, an annuitant-selection factor (people who buy annuities
// live longer than the population — their mortality is scaled to 70%), and
// an expense load. Tuned so a 65-year-old immediate annuity lands near 6.9%
// and a 65-to-85 deferred contract near 54%, inside the range of 2025 quotes.
// REPRESENTATIVE ONLY: a real quote replaces this figure, and the stream's own
// payout is what the projection uses.
const ANNUITY_PRICING = Object.freeze({ rate: 0.045, selection: 0.70, load: 0.06 });
// SECURE 2.0 §202 dollar limit on premiums for a qualifying longevity annuity
// contract. $210,000 for 2026 per IRS Notice 2025-67 (the 2026 cost-of-living
// adjustments), unchanged from 2025 (Notice 2024-80); indexed from the
// $200,000 statutory base in $10,000 steps, which is why it can hold still
// for a year. A QLAC is a DEFERRED annuity bought with pre-tax money; an
// immediate annuity bought from an IRA is not capped.
const QLAC_PREMIUM_LIMIT_2026 = 210000;
const QLAC_MAX_START_AGE = 85;
const annuitySurvival = (from, to, sel) => {
  let p = 1;
  for (let a = from; a < to; a++) p *= 1 - Math.min(1, mortalityQx(a) * sel);
  return p;
};
// Present value, at `startAge`, of $1 a year for life (joint: for as long as
// either of two same-age lives survives), with `cola` escalation.
const annuityFactor = (startAge, { rate, selection }, joint = false, cola = 0) => {
  let v = 0;
  for (let t = 0; t < 70; t++) {
    const p = annuitySurvival(startAge, startAge + t, selection);
    const pj = joint ? 1 - (1 - p) * (1 - p) : p;
    if (pj <= 0) break;
    v += pj * Math.pow(1 + cola, t) / Math.pow(1 + rate, t);
  }
  return v;
};
// Annual payout per dollar of premium: bought at purchaseAge, paying from
// startAge for life. Deferral is credited with the pricing rate and with
// survivorship — the mortality credits that make a QLAC pay several times an
// immediate annuity.
const annuityPayoutRate = ({ purchaseAge, startAge, joint = false, cola = 0 }, pricing = ANNUITY_PRICING) => {
  const p = Math.max(MORTALITY_MIN_AGE, Math.round(Number(purchaseAge) || 0));
  const st = Math.max(p, Math.round(Number(startAge) || p));
  const pd = annuitySurvival(p, st, pricing.selection);
  const pj = joint ? 1 - (1 - pd) * (1 - pd) : pd;
  const factor = pj * annuityFactor(st, pricing, joint, cola) / Math.pow(1 + pricing.rate, st - p);
  return factor > 0 ? (1 - pricing.load) / factor : 0;
};
// IRS Pub 939 exclusion ratio for a non-qualified annuity: the share of each
// payment that is a return of after-tax premium. Expected return = annual
// payout × the Table V expectancy at the start age; this app's life table
// stands in for Table V.
const annuityExclusionRatio = (premium, annualPayout, startAge, joint = false) => {
  if (!(premium > 0) || !(annualPayout > 0)) return 0;
  const yrs = joint ? lifeExpectancyAt(startAge) + 2 : lifeExpectancyAt(startAge);
  const expected = annualPayout * Math.max(1, yrs);
  return Math.max(0, Math.min(1, premium / expected));
};
// The excluded (return-of-premium) part of this year's payout on a
// non-qualified contract, drawing the basis down as it goes. Qualified
// contracts and streams with no premium exclude nothing.
const annuityExcludedPortion = (stream, state, payout) => {
  if (!state || state.qualified || !(state.basisRemaining > 0) || !(payout > 0)) return 0;
  const ratio = stream.exclusionRatio > 0 ? Math.min(1, stream.exclusionRatio)
    : annuityExclusionRatio(state.paidPremium || 0, stream.amount * (state.funded || 1), stream.startAge, !!stream.survivorBenefit);
  const ex = Math.min(payout * ratio, state.basisRemaining);
  state.basisRemaining -= ex;
  return ex;
};
// The stream's purchase, if it describes one: an annuity with a premium and a
// funding source is BOUGHT in the projection (the premium leaves the account at
// purchaseAge); one without is income the household already owns.
const annuityPurchaseOf = (stream) =>
  stream && stream.type === 'annuity' && stream.premium > 0 && stream.fundedFrom && stream.fundedFrom !== 'none'
    ? { premium: stream.premium, fundedFrom: stream.fundedFrom, purchaseAge: stream.purchaseAge ?? stream.startAge }
    : null;
// A deferred annuity bought with pre-tax money is a QLAC and carries the
// premium cap; an immediate one does not.
const annuityIsQLAC = (stream) => {
  const p = annuityPurchaseOf(stream);
  return !!(p && p.fundedFrom === 'pretax' && stream.startAge > p.purchaseAge);
};

// IRS Pub 590-B, Appendix B, Table II (Joint and Last Survivor Life Expectancy).
// Governs when the spouse is the sole designated beneficiary AND more than 10
// years younger. Extracted directly from the publication PDF -- not transcribed
// by hand, not interpolated, not curve fitted. Three independent checks confirm
// the extraction:
//   1. the 4,640 parsed pairs agree wherever the printed blocks overlap, with
//      zero conflicts;
//   2. the result is perfectly symmetric, as any joint life expectancy must be;
//   3. Table II at exactly a 10-year gap reproduces the Uniform Lifetime divisor
//      at every age tested. That identity is what makes the ">10 years younger"
//      rule meaningful, and any row/column misalignment in the parse would have
//      broken it immediately.
// The publication's own worked example (owner 75, spouse 64 -> 25.3) is pinned
// as a test, alongside the 10-year identity.
//
// Only the reachable slice is stored: owner 72+ (the earliest SECURE 2.0 start
// age) and spouse 20 through owner-11. Each row is comma-separated factors
// indexed from RMD_JOINT_MIN_SPOUSE_AGE.
const RMD_JOINT_MIN_SPOUSE_AGE = 20;
const RMD_JOINT_FACTORS = {
  72: '65.1,64.2,63.2,62.2,61.3,60.3,59.3,58.4,57.4,56.5,55.5,54.5,53.6,52.6,51.7,50.8,49.8,48.9,47.9,47,46,45.1,44.2,43.2,42.3,41.4,40.5,39.6,38.7,37.8,36.9,36,35.2,34.3,33.5,32.7,31.9,31.1,30.3,29.5,28.8,28.1,27.4',
  73: '65.1,64.2,63.2,62.2,61.2,60.3,59.3,58.4,57.4,56.4,55.5,54.5,53.6,52.6,51.7,50.7,49.8,48.8,47.9,46.9,46,45.1,44.1,43.2,42.3,41.4,40.4,39.5,38.6,37.7,36.8,36,35.1,34.2,33.4,32.6,31.7,30.9,30.1,29.4,28.6,27.9,27.2,26.5',
  74: '65.1,64.1,63.2,62.2,61.2,60.3,59.3,58.3,57.4,56.4,55.5,54.5,53.6,52.6,51.7,50.7,49.8,48.8,47.9,46.9,46,45,44.1,43.2,42.2,41.3,40.4,39.5,38.6,37.7,36.8,35.9,35,34.1,33.3,32.4,31.6,30.8,30,29.2,28.4,27.7,27,26.2,25.5',
  75: '65.1,64.1,63.2,62.2,61.2,60.3,59.3,58.3,57.4,56.4,55.5,54.5,53.5,52.6,51.6,50.7,49.7,48.8,47.8,46.9,45.9,45,44.1,43.1,42.2,41.3,40.3,39.4,38.5,37.6,36.7,35.8,34.9,34.1,33.2,32.4,31.5,30.7,29.9,29.1,28.3,27.5,26.8,26.1,25.3,24.6',
  76: '65.1,64.1,63.2,62.2,61.2,60.2,59.3,58.3,57.4,56.4,55.4,54.5,53.5,52.6,51.6,50.7,49.7,48.8,47.8,46.9,45.9,45,44,43.1,42.2,41.2,40.3,39.4,38.5,37.5,36.6,35.7,34.9,34,33.1,32.3,31.4,30.6,29.8,29,28.2,27.4,26.6,25.9,25.2,24.4,23.7',
  77: '65.1,64.1,63.1,62.2,61.2,60.2,59.3,58.3,57.3,56.4,55.4,54.5,53.5,52.6,51.6,50.7,49.7,48.8,47.8,46.9,45.9,45,44,43.1,42.1,41.2,40.3,39.3,38.4,37.5,36.6,35.7,34.8,33.9,33,32.2,31.3,30.5,29.7,28.8,28,27.3,26.5,25.7,25,24.3,23.5,22.9',
  78: '65.1,64.1,63.1,62.2,61.2,60.2,59.3,58.3,57.3,56.4,55.4,54.5,53.5,52.6,51.6,50.6,49.7,48.7,47.8,46.8,45.9,44.9,44,43,42.1,41.2,40.2,39.3,38.4,37.5,36.5,35.6,34.7,33.9,33,32.1,31.2,30.4,29.6,28.7,27.9,27.1,26.4,25.6,24.8,24.1,23.4,22.7,22',
  79: '65.1,64.1,63.1,62.2,61.2,60.2,59.3,58.3,57.3,56.4,55.4,54.5,53.5,52.5,51.6,50.6,49.7,48.7,47.8,46.8,45.9,44.9,44,43,42.1,41.1,40.2,39.3,38.3,37.4,36.5,35.6,34.7,33.8,32.9,32,31.2,30.3,29.5,28.7,27.8,27,26.2,25.5,24.7,23.9,23.2,22.5,21.8,21.1',
  80: '65.1,64.1,63.1,62.1,61.2,60.2,59.2,58.3,57.3,56.4,55.4,54.4,53.5,52.5,51.6,50.6,49.7,48.7,47.8,46.8,45.9,44.9,43.9,43,42.1,41.1,40.2,39.2,38.3,37.4,36.5,35.5,34.6,33.7,32.9,32,31.1,30.3,29.4,28.6,27.8,26.9,26.1,25.3,24.6,23.8,23.1,22.3,21.6,20.9,20.2',
  81: '65.1,64.1,63.1,62.1,61.2,60.2,59.2,58.3,57.3,56.4,55.4,54.4,53.5,52.5,51.6,50.6,49.7,48.7,47.7,46.8,45.8,44.9,43.9,43,42,41.1,40.1,39.2,38.3,37.3,36.4,35.5,34.6,33.7,32.8,31.9,31.1,30.2,29.3,28.5,27.7,26.9,26,25.2,24.5,23.7,22.9,22.2,21.5,20.7,20,19.4',
  82: '65.1,64.1,63.1,62.1,61.2,60.2,59.2,58.3,57.3,56.3,55.4,54.4,53.5,52.5,51.6,50.6,49.7,48.7,47.7,46.8,45.8,44.9,43.9,43,42,41.1,40.1,39.2,38.3,37.3,36.4,35.5,34.6,33.7,32.8,31.9,31,30.1,29.3,28.4,27.6,26.8,26,25.2,24.4,23.6,22.8,22.1,21.3,20.6,19.9,19.2,18.5',
  83: '65.1,64.1,63.1,62.1,61.2,60.2,59.2,58.3,57.3,56.3,55.4,54.4,53.5,52.5,51.6,50.6,49.6,48.7,47.7,46.8,45.8,44.9,43.9,43,42,41.1,40.1,39.2,38.2,37.3,36.4,35.4,34.5,33.6,32.7,31.8,31,30.1,29.2,28.4,27.5,26.7,25.9,25.1,24.3,23.5,22.7,22,21.2,20.5,19.7,19,18.3,17.7',
  84: '65.1,64.1,63.1,62.1,61.2,60.2,59.2,58.3,57.3,56.3,55.4,54.4,53.5,52.5,51.5,50.6,49.6,48.7,47.7,46.8,45.8,44.9,43.9,42.9,42,41,40.1,39.2,38.2,37.3,36.3,35.4,34.5,33.6,32.7,31.8,30.9,30,29.2,28.3,27.5,26.7,25.8,25,24.2,23.4,22.6,21.9,21.1,20.4,19.6,18.9,18.2,17.5,16.8',
  85: '65.1,64.1,63.1,62.1,61.2,60.2,59.2,58.3,57.3,56.3,55.4,54.4,53.5,52.5,51.5,50.6,49.6,48.7,47.7,46.8,45.8,44.8,43.9,42.9,42,41,40.1,39.1,38.2,37.3,36.3,35.4,34.5,33.6,32.7,31.8,30.9,30,29.1,28.3,27.4,26.6,25.8,25,24.1,23.3,22.6,21.8,21,20.3,19.5,18.8,18.1,17.4,16.7,16',
  86: '65.1,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.4,54.4,53.5,52.5,51.5,50.6,49.6,48.7,47.7,46.7,45.8,44.8,43.9,42.9,42,41,40.1,39.1,38.2,37.2,36.3,35.4,34.5,33.5,32.6,31.7,30.9,30,29.1,28.2,27.4,26.6,25.7,24.9,24.1,23.3,22.5,21.7,20.9,20.2,19.4,18.7,17.9,17.2,16.5,15.9,15.2',
  87: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.4,54.4,53.4,52.5,51.5,50.6,49.6,48.7,47.7,46.7,45.8,44.8,43.9,42.9,42,41,40.1,39.1,38.2,37.2,36.3,35.4,34.4,33.5,32.6,31.7,30.8,29.9,29.1,28.2,27.4,26.5,25.7,24.9,24,23.2,22.4,21.6,20.9,20.1,19.3,18.6,17.8,17.1,16.4,15.7,15.1,14.4',
  88: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.4,54.4,53.4,52.5,51.5,50.6,49.6,48.7,47.7,46.7,45.8,44.8,43.9,42.9,42,41,40,39.1,38.2,37.2,36.3,35.3,34.4,33.5,32.6,31.7,30.8,29.9,29,28.2,27.3,26.5,25.6,24.8,24,23.2,22.4,21.6,20.8,20,19.2,18.5,17.7,17,16.3,15.6,14.9,14.3,13.7',
  89: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.4,54.4,53.4,52.5,51.5,50.6,49.6,48.7,47.7,46.7,45.8,44.8,43.9,42.9,41.9,41,40,39.1,38.1,37.2,36.3,35.3,34.4,33.5,32.6,31.7,30.8,29.9,29,28.2,27.3,26.4,25.6,24.8,24,23.1,22.3,21.5,20.7,20,19.2,18.4,17.7,16.9,16.2,15.5,14.8,14.2,13.5,12.9',
  90: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.4,54.4,53.4,52.5,51.5,50.6,49.6,48.6,47.7,46.7,45.8,44.8,43.9,42.9,41.9,41,40,39.1,38.1,37.2,36.3,35.3,34.4,33.5,32.6,31.7,30.8,29.9,29,28.1,27.3,26.4,25.6,24.7,23.9,23.1,22.3,21.5,20.7,19.9,19.1,18.4,17.6,16.9,16.1,15.4,14.8,14.1,13.4,12.8,12.2',
  91: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.6,49.6,48.6,47.7,46.7,45.8,44.8,43.9,42.9,41.9,41,40,39.1,38.1,37.2,36.2,35.3,34.4,33.5,32.5,31.6,30.7,29.9,29,28.1,27.3,26.4,25.6,24.7,23.9,23.1,22.3,21.5,20.7,19.9,19.1,18.3,17.5,16.8,16.1,15.3,14.6,14,13.3,12.7,12.1,11.5',
  92: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.6,49.6,48.6,47.7,46.7,45.8,44.8,43.8,42.9,41.9,41,40,39.1,38.1,37.2,36.2,35.3,34.4,33.5,32.5,31.6,30.7,29.8,29,28.1,27.2,26.4,25.5,24.7,23.9,23,22.2,21.4,20.6,19.8,19,18.3,17.5,16.7,16,15.3,14.6,13.9,13.2,12.6,11.9,11.4,10.8',
  93: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.6,49.6,48.6,47.7,46.7,45.8,44.8,43.8,42.9,41.9,41,40,39.1,38.1,37.2,36.2,35.3,34.4,33.4,32.5,31.6,30.7,29.8,29,28.1,27.2,26.4,25.5,24.7,23.8,23,22.2,21.4,20.6,19.8,19,18.2,17.4,16.7,15.9,15.2,14.5,13.8,13.1,12.5,11.9,11.3,10.7,10.1',
  94: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.6,49.6,48.6,47.7,46.7,45.8,44.8,43.8,42.9,41.9,41,40,39.1,38.1,37.2,36.2,35.3,34.4,33.4,32.5,31.6,30.7,29.8,28.9,28.1,27.2,26.3,25.5,24.7,23.8,23,22.2,21.4,20.6,19.8,19,18.2,17.4,16.6,15.9,15.2,14.4,13.7,13.1,12.4,11.8,11.2,10.6,10,9.5',
  95: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.6,49.6,48.6,47.7,46.7,45.8,44.8,43.8,42.9,41.9,41,40,39.1,38.1,37.2,36.2,35.3,34.4,33.4,32.5,31.6,30.7,29.8,28.9,28.1,27.2,26.3,25.5,24.6,23.8,23,22.2,21.4,20.6,19.7,18.9,18.2,17.4,16.6,15.9,15.1,14.4,13.7,13,12.3,11.7,11.1,10.5,9.9,9.4,8.9',
  96: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.6,49.6,48.6,47.7,46.7,45.8,44.8,43.8,42.9,41.9,41,40,39.1,38.1,37.2,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.2,26.3,25.5,24.6,23.8,23,22.2,21.3,20.5,19.7,18.9,18.1,17.4,16.6,15.8,15.1,14.3,13.6,12.9,12.3,11.6,11,10.4,9.9,9.3,8.8,8.4',
  97: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.6,49.6,48.6,47.7,46.7,45.8,44.8,43.8,42.9,41.9,41,40,39.1,38.1,37.2,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.2,26.3,25.5,24.6,23.8,23,22.1,21.3,20.5,19.7,18.9,18.1,17.3,16.6,15.8,15,14.3,13.6,12.9,12.2,11.6,11,10.4,9.8,9.2,8.7,8.3,7.8',
  98: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.6,49.6,48.6,47.7,46.7,45.8,44.8,43.8,42.9,41.9,41,40,39.1,38.1,37.2,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.2,26.3,25.5,24.6,23.8,22.9,22.1,21.3,20.5,19.7,18.9,18.1,17.3,16.5,15.8,15,14.3,13.6,12.9,12.2,11.5,10.9,10.3,9.7,9.2,8.7,8.2,7.7,7.3',
  99: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.6,49.6,48.6,47.7,46.7,45.8,44.8,43.8,42.9,41.9,41,40,39.1,38.1,37.2,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.2,26.3,25.4,24.6,23.8,22.9,22.1,21.3,20.5,19.7,18.9,18.1,17.3,16.5,15.7,15,14.3,13.5,12.8,12.2,11.5,10.9,10.2,9.7,9.1,8.6,8.1,7.6,7.2,6.8',
  100: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.6,49.6,48.6,47.7,46.7,45.8,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.8,22.9,22.1,21.3,20.5,19.7,18.9,18.1,17.3,16.5,15.7,15,14.2,13.5,12.8,12.1,11.5,10.8,10.2,9.6,9.1,8.5,8,7.6,7.2,6.8,6.4',
  101: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.6,49.6,48.6,47.7,46.7,45.8,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.8,22.9,22.1,21.3,20.5,19.7,18.9,18.1,17.3,16.5,15.7,15,14.2,13.5,12.8,12.1,11.4,10.8,10.2,9.6,9,8.5,8,7.5,7.1,6.7,6.3,6',
  102: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.6,49.6,48.6,47.7,46.7,45.8,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.7,22.9,22.1,21.3,20.5,19.7,18.8,18,17.3,16.5,15.7,14.9,14.2,13.5,12.8,12.1,11.4,10.8,10.1,9.6,9,8.5,8,7.5,7,6.6,6.3,5.9,5.6',
  103: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.5,49.6,48.6,47.7,46.7,45.8,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.7,22.9,22.1,21.3,20.5,19.6,18.8,18,17.3,16.5,15.7,14.9,14.2,13.5,12.8,12.1,11.4,10.7,10.1,9.5,9,8.4,7.9,7.4,7,6.6,6.2,5.9,5.5,5.2',
  104: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.5,49.6,48.6,47.7,46.7,45.8,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.7,22.9,22.1,21.3,20.5,19.6,18.8,18,17.2,16.5,15.7,14.9,14.2,13.5,12.7,12,11.4,10.7,10.1,9.5,8.9,8.4,7.9,7.4,7,6.6,6.2,5.8,5.5,5.2,4.9',
  105: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.5,49.6,48.6,47.7,46.7,45.7,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.7,22.9,22.1,21.3,20.5,19.6,18.8,18,17.2,16.5,15.7,14.9,14.2,13.4,12.7,12,11.4,10.7,10.1,9.5,8.9,8.4,7.9,7.4,6.9,6.5,6.1,5.8,5.4,5.1,4.9,4.6',
  106: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.5,49.6,48.6,47.7,46.7,45.7,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.7,22.9,22.1,21.3,20.5,19.6,18.8,18,17.2,16.5,15.7,14.9,14.2,13.4,12.7,12,11.4,10.7,10.1,9.5,8.9,8.4,7.9,7.4,6.9,6.5,6.1,5.8,5.4,5.1,4.8,4.6,4.3',
  107: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.5,49.6,48.6,47.7,46.7,45.7,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.7,22.9,22.1,21.3,20.5,19.6,18.8,18,17.2,16.5,15.7,14.9,14.2,13.4,12.7,12,11.4,10.7,10.1,9.5,8.9,8.4,7.9,7.4,6.9,6.5,6.1,5.8,5.4,5.1,4.8,4.6,4.3,4.1',
  108: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.5,49.6,48.6,47.7,46.7,45.7,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.7,22.9,22.1,21.3,20.5,19.6,18.8,18,17.2,16.5,15.7,14.9,14.2,13.4,12.7,12,11.4,10.7,10.1,9.5,8.9,8.4,7.8,7.4,6.9,6.5,6.1,5.7,5.4,5.1,4.8,4.5,4.3,4.1,3.9',
  109: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.5,49.6,48.6,47.7,46.7,45.7,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.7,22.9,22.1,21.3,20.4,19.6,18.8,18,17.2,16.4,15.7,14.9,14.2,13.4,12.7,12,11.3,10.7,10.1,9.5,8.9,8.4,7.8,7.4,6.9,6.5,6.1,5.7,5.4,5.1,4.8,4.5,4.3,4.1,3.9,3.7',
  110: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.5,49.6,48.6,47.7,46.7,45.7,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.7,22.9,22.1,21.3,20.4,19.6,18.8,18,17.2,16.4,15.7,14.9,14.2,13.4,12.7,12,11.3,10.7,10.1,9.5,8.9,8.3,7.8,7.4,6.9,6.5,6.1,5.7,5.4,5.1,4.8,4.5,4.3,4.1,3.9,3.7,3.5',
  111: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.5,49.6,48.6,47.7,46.7,45.7,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.7,22.9,22.1,21.3,20.4,19.6,18.8,18,17.2,16.4,15.7,14.9,14.2,13.4,12.7,12,11.3,10.7,10.1,9.5,8.9,8.3,7.8,7.3,6.9,6.5,6.1,5.7,5.4,5.1,4.8,4.5,4.3,4.1,3.9,3.7,3.5,3.4',
  112: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.5,49.6,48.6,47.7,46.7,45.7,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.7,22.9,22.1,21.3,20.4,19.6,18.8,18,17.2,16.4,15.7,14.9,14.2,13.4,12.7,12,11.3,10.7,10.1,9.5,8.9,8.3,7.8,7.3,6.9,6.5,6.1,5.7,5.4,5.1,4.8,4.5,4.3,4,3.8,3.7,3.5,3.4,3.2',
  113: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.5,49.6,48.6,47.7,46.7,45.7,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.7,22.9,22.1,21.3,20.4,19.6,18.8,18,17.2,16.4,15.7,14.9,14.2,13.4,12.7,12,11.3,10.7,10,9.4,8.9,8.3,7.8,7.3,6.9,6.4,6.1,5.7,5.3,5,4.7,4.5,4.2,4,3.8,3.6,3.5,3.4,3.2,3.1',
  114: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.5,49.6,48.6,47.7,46.7,45.7,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.7,22.9,22.1,21.3,20.4,19.6,18.8,18,17.2,16.4,15.7,14.9,14.1,13.4,12.7,12,11.3,10.7,10,9.4,8.9,8.3,7.8,7.3,6.9,6.4,6,5.7,5.3,5,4.7,4.4,4.2,4,3.8,3.6,3.5,3.3,3.2,3.1,3',
  115: '65,64.1,63.1,62.1,61.1,60.2,59.2,58.2,57.3,56.3,55.3,54.4,53.4,52.5,51.5,50.5,49.6,48.6,47.7,46.7,45.7,44.8,43.8,42.9,41.9,41,40,39,38.1,37.1,36.2,35.3,34.3,33.4,32.5,31.6,30.7,29.8,28.9,28,27.1,26.3,25.4,24.6,23.7,22.9,22.1,21.3,20.4,19.6,18.8,18,17.2,16.4,15.7,14.9,14.1,13.4,12.7,12,11.3,10.7,10,9.4,8.8,8.3,7.8,7.3,6.8,6.4,6,5.6,5.3,5,4.7,4.4,4.2,4,3.8,3.6,3.4,3.3,3.2,3.1,3,2.9',
};

const RMD_FACTORS = {
  72: 27.4, 73: 26.5, 74: 25.5, 75: 24.6, 76: 23.7, 77: 22.9, 78: 22.0, 79: 21.1,
  80: 20.2, 81: 19.4, 82: 18.5, 83: 17.7, 84: 16.8, 85: 16.0, 86: 15.2, 87: 14.4,
  88: 13.7, 89: 12.9, 90: 12.2, 91: 11.5, 92: 10.8, 93: 10.1, 94: 9.5, 95: 8.9,
  96: 8.4, 97: 7.8, 98: 7.3, 99: 6.8, 100: 6.4, 101: 6.0, 102: 5.6, 103: 5.2,
  104: 4.9, 105: 4.6, 106: 4.3, 107: 4.0, 108: 3.7, 109: 3.4, 110: 3.1, 111: 2.9,
  112: 2.6, 113: 2.4, 114: 2.1, 115: 1.9, 116: 1.9, 117: 1.9, 118: 1.9, 119: 1.9, 120: 1.9
};

// Medicare IRMAA Thresholds 2026 (based on 2024 MAGI with 2-year lookback). Source: CMS
// "2026 Medicare Parts A & B Premiums and Deductibles" fact sheet. Standard Part B = $202.90/mo.
// partB = TOTAL monthly Part B premium for the tier (standard 202.90 × 1.0/1.4/2.0/2.6/3.2/3.4);
// partD = monthly Part D IRMAA surcharge for the tier. Name kept for stability; values are 2026.
const IRMAA_THRESHOLDS_2025 = {
  single: [
    { maxIncome: 109000, partB: 202.90, partD: 0 },
    { maxIncome: 137000, partB: 284.10, partD: 14.50 },
    { maxIncome: 171000, partB: 405.80, partD: 37.50 },
    { maxIncome: 205000, partB: 527.50, partD: 60.40 },
    { maxIncome: 500000, partB: 649.20, partD: 83.30 },
    { maxIncome: Infinity, partB: 689.90, partD: 91.00 }
  ],
  married_joint: [
    { maxIncome: 218000, partB: 202.90, partD: 0 },
    { maxIncome: 274000, partB: 284.10, partD: 14.50 },
    { maxIncome: 342000, partB: 405.80, partD: 37.50 },
    { maxIncome: 410000, partB: 527.50, partD: 60.40 },
    { maxIncome: 750000, partB: 649.20, partD: 83.30 },
    { maxIncome: Infinity, partB: 689.90, partD: 91.00 }
  ],
  married_separate: [
    { maxIncome: 109000, partB: 202.90, partD: 0 },
    { maxIncome: 391000, partB: 649.20, partD: 83.30 },
    { maxIncome: Infinity, partB: 689.90, partD: 91.00 }
  ]
};

// 2027 — CMS fact sheet, November 17, 2026. The tiers read against 2025 MAGI.
// Part B is the total monthly premium in the tier; Part D the monthly add-on.
const IRMAA_THRESHOLDS_2027 = {
  single: [
    { maxIncome: 112000, partB: 209.40, partD: 0 },
    { maxIncome: 141000, partB: 293.10, partD: 15.40 },
    { maxIncome: 177000, partB: 418.80, partD: 39.70 },
    { maxIncome: 212000, partB: 544.40, partD: 64.00 },
    { maxIncome: 500000, partB: 670.00, partD: 88.30 },
    { maxIncome: Infinity, partB: 711.80, partD: 96.40 }
  ],
  married_joint: [
    { maxIncome: 224000, partB: 209.40, partD: 0 },
    { maxIncome: 282000, partB: 293.10, partD: 15.40 },
    { maxIncome: 354000, partB: 418.80, partD: 39.70 },
    { maxIncome: 424000, partB: 544.40, partD: 64.00 },
    { maxIncome: 750000, partB: 670.00, partD: 88.30 },
    { maxIncome: Infinity, partB: 711.80, partD: 96.40 }
  ],
  married_separate: [
    { maxIncome: 112000, partB: 209.40, partD: 0 },
    { maxIncome: 388000, partB: 670.00, partD: 88.30 },
    { maxIncome: Infinity, partB: 711.80, partD: 96.40 }
  ]
};

// Social Security Full Retirement Age by birth year
const SS_FULL_RETIREMENT_AGE = {
  1943: 66, 1944: 66, 1945: 66, 1946: 66, 1947: 66, 1948: 66, 1949: 66, 1950: 66, 1951: 66, 1952: 66, 1953: 66, 1954: 66,
  1955: 66.167, 1956: 66.333, 1957: 66.5, 1958: 66.667, 1959: 66.833,
  1960: 67, // 1960 and later = 67
};

// Pre-1943 FRA phase-in. SSA: 1937 and earlier = 65; 1938-1942 phase from 65y2m to 65y10m.
const SS_FRA_PRE_1943 = {
  1938: 65 + 2/12, 1939: 65 + 4/12, 1940: 65 + 6/12,
  1941: 65 + 8/12, 1942: 65 + 10/12,
};

// Single source of truth for FRA lookup. Used by calculateSSBenefit and the
// SS earnings-test caller. Defends against missing/invalid birth years and
// against the prior fallthrough that treated all pre-1943 cohorts as FRA 67.
const getFullRetirementAge = (birthYear) => {
  if (!birthYear || typeof birthYear !== 'number') return 67;
  if (birthYear <= 1937) return 65;
  if (birthYear >= 1960) return 67;
  return SS_FRA_PRE_1943[birthYear] || SS_FULL_RETIREMENT_AGE[birthYear] || 67;
};

// ACA Federal Poverty Level — 2025 HHS guidelines (48 contiguous states), which
// govern PREMIUM TAX CREDITS for the 2026 coverage year (the ACA uses the prior
// year's FPL). $15,650 for one person + $5,500 per additional person.
// Name kept for stability; values are the 2025 guidelines / 2026 coverage year.
const ACA_FPL_2025 = {
  1: 15650, 2: 21150, 3: 26650, 4: 32150, 5: 37650, 6: 43150, 7: 48650, 8: 54150
};

// 2026 HHS poverty guidelines (48 states and DC), which set 2027 coverage.
const ACA_FPL_2026 = {
  1: 15960, 2: 21640, 3: 27320, 4: 33000, 5: 38680, 6: 44360, 7: 50040, 8: 55720
};

// Post-ARPA applicable-percentage table for 2026 (IRS Rev. Proc. 2025-25).
// The enhanced ARPA/IRA subsidies expired 12/31/2025: the 400% FPL hard cliff is
// BACK, and the required contribution runs 2.10% → 9.96% of MAGI with linear
// interpolation inside each band. Rows: from `lo`% to `hi`% of FPL, the
// contribution percentage interpolates pctLo → pctHi.
const ACA_APPLICABLE_PCT_2026 = [
  { lo: 100, hi: 133, pctLo: 0.0210, pctHi: 0.0210 },
  { lo: 133, hi: 150, pctLo: 0.0314, pctHi: 0.0419 },
  { lo: 150, hi: 200, pctLo: 0.0419, pctHi: 0.0660 },
  { lo: 200, hi: 250, pctLo: 0.0660, pctHi: 0.0844 },
  { lo: 250, hi: 300, pctLo: 0.0844, pctHi: 0.0996 },
  { lo: 300, hi: 400, pctLo: 0.0996, pctHi: 0.0996 },
];

// 2027 — IRS Rev. Proc. 2026-26. The enhanced credits have not been restored,
// so the 400% cliff stands; the band edges are the 2026 ones.
const ACA_APPLICABLE_PCT_2027 = [
  { lo: 100, hi: 133, pctLo: 0.0215, pctHi: 0.0215 },
  { lo: 133, hi: 150, pctLo: 0.0323, pctHi: 0.0430 },
  { lo: 150, hi: 200, pctLo: 0.0430, pctHi: 0.0678 },
  { lo: 200, hi: 250, pctLo: 0.0678, pctHi: 0.0866 },
  { lo: 250, hi: 300, pctLo: 0.0866, pctHi: 0.1022 },
  { lo: 300, hi: 400, pctLo: 0.1022, pctHi: 0.1022 },
];

// QCD (Qualified Charitable Distribution) constants
// QCDs allow direct IRA-to-charity transfers that satisfy RMD but aren't taxable income
const QCD_ANNUAL_LIMIT = 111000; // 2026 limit per person (indexed for inflation under SECURE 2.0; was 108k in 2025)
const QCD_START_AGE = 70; // Must be 70½ or older (we use 70 for simplicity)

// Social Security Earnings Test (2026 values per SSA COLA fact sheet, inflation-indexed)
// Before FRA: $1 withheld per $2 earned above limit
// Year of FRA: $1 withheld per $3 earned above higher limit (only months before FRA)
// After FRA: no limit
// Names kept for stability; values are 2026.
// ── SOCIAL SECURITY TRUST-FUND SHORTFALL ─────────────────────────────────────
// 2026 Trustees Report (intermediate assumptions): the retirement and
// survivors fund (OASI) runs out in late 2032, after which its income pays 78%
// of scheduled benefits; if it were combined with the disability fund (OASDI),
// the combined reserves last into 2034 and then pay 83%. By law, benefits are
// cut to what the fund's income can pay unless Congress acts — it always has
// so far, which is why full benefits stay the default. The payable share then
// declines slowly (to about 62–65% by 2100); a flat cut from the depletion
// year is the conventional planning simplification, stated as such.
const SS_SHORTFALL_PRESETS = Object.freeze({
  oasi: Object.freeze({ year: 2033, payable: 0.78 }),
  combined: Object.freeze({ year: 2034, payable: 0.83 }),
});
// The share of scheduled Social Security this plan assumes is paid in `year`:
// 1 unless pi.ssShortfall names a cut ('oasi', 'combined', or 'custom' with
// pi.ssShortfallYear and pi.ssShortfallPayable).
const ssPayableShare = (pi = {}, year) => {
  const mode = pi.ssShortfall;
  const cut = SS_SHORTFALL_PRESETS[mode] || (mode === 'custom'
    ? { year: Number(pi.ssShortfallYear), payable: Number(pi.ssShortfallPayable) } : null);
  if (!cut || !Number.isFinite(cut.year) || !Number.isFinite(cut.payable)) return 1;
  return year >= cut.year ? Math.min(1, Math.max(0, cut.payable)) : 1;
};

const SS_EARNINGS_TEST_LIMIT_2025 = 24480;     // Annual limit for years before FRA year
const SS_EARNINGS_TEST_FRA_LIMIT_2025 = 65160;  // Annual limit in the year you reach FRA

// Standard Medicare Part B premium (2025) — used to calculate IRMAA surcharge (amount ABOVE standard)
const MEDICARE_PART_B_STANDARD_2025 = 202.90; // 2026 standard Part B premium per month (CMS). Name kept for stability; value is 2026.

// States that tax Social Security benefits (2025/2026)
// Most have income-based exemptions, but we include them as "may tax SS"
// All other states with income tax exempt SS entirely
const STATES_THAT_TAX_SS = new Set([
  // Montana removed for 2026 — HB148 exempts Social Security starting 2026.
  // West Virginia removed for 2026 — SB 2033 phase-out complete, SS fully exempt.
  'Colorado', 'Connecticut', 'Minnesota',
  'New Mexico', 'Rhode Island', 'Utah', 'Vermont'
]);

// Calculate IRMAA premiums based on MAGI.
// Both the MAGI tier thresholds AND the premium dollar amounts are indexed
// forward by the general inflation rate. Previously only the thresholds were
// indexed while the premiums stayed frozen at base-year dollars, which
// systematically understated late-life Medicare surcharges in a projection
// where every other dollar figure is nominal (inflated).
// ── HOW CLOSE IS THIS YEAR TO A MEDICARE CLIFF? ──────────────────────────────
// IRMAA is a step function, not a slope: exceeding a tier edge by one dollar
// costs the entire surcharge, for a full year, per person. That makes proximity
// to an edge a real property of a plan year — any extra income trips it, not
// just a Roth conversion — and nothing in the model surfaced it.
//
// Returns the next edge ABOVE the given MAGI and the distance to it, or null
// when already in the top tier (where there is no further cliff to fall off).
//
// Filing status must come from the year being asked about, not from the plan:
// survivorship switches married_joint to single mid-projection, and the single
// thresholds are roughly half. A year that sat comfortably inside a band while
// filing jointly can be a dollar from the edge as a survivor.
const nextIRMAAThreshold = (magi, filingStatus, yearsFromNow = 0, inflationRate = 0.03) => {
  const lookupStatus = filingStatus === 'head_of_household' ? 'single' : filingStatus;
  const { table: irmaaTable, factor: inflationFactor } = publishedFor('irmaa', yearsFromNow, inflationRate);
  const thresholds = irmaaTable[lookupStatus] || irmaaTable.married_joint;
  const income = Math.max(0, magi || 0);
  for (let i = 0; i < thresholds.length; i++) {
    const max = thresholds[i].maxIncome;
    // The top tier is open-ended (null / Infinity depending on the table) — there
    // is no edge beyond it.
    if (max === null || max === undefined || max === Infinity) continue;
    const edge = max * inflationFactor;
    if (income <= edge) return { threshold: edge, distance: edge - income, tier: i };
  }
  return null;
};

const calculateIRMAA = (magi, filingStatus, yearsFromNow = 0, inflationRate = 0.03) => {
  // Head of household uses single thresholds per CMS rules
  const lookupStatus = filingStatus === 'head_of_household' ? 'single' : filingStatus;
  const { table: irmaaTable, factor: inflationFactor } = publishedFor('irmaa', yearsFromNow, inflationRate);
  const thresholds = irmaaTable[lookupStatus] || irmaaTable.married_joint;

  // Find the applicable tier.
  //
  // CMS's table is inclusive at every boundary EXCEPT the last one: the tiers
  // read "greater than $109,000 and less than or equal to $137,000", but the
  // top pair reads "greater than $205,000 and LESS THAN $500,000" / "greater
  // than or equal to $500,000". So a MAGI landing exactly on the final
  // threshold ($500,000 single, $750,000 joint, $391,000 married-separate)
  // belongs to the TOP tier, not the one below it — the only boundary in the
  // table where the dollar itself crosses over. Indexed loop rather than
  // indexOf, which is O(n) per tier and would pick the wrong index if two
  // tiers ever held equal values.
  for (let i = 0; i < thresholds.length; i++) {
    const tier = thresholds[i];
    const adjustedMax = tier.maxIncome === Infinity ? Infinity : tier.maxIncome * inflationFactor;
    const isLastFinite = i === thresholds.length - 2;
    if (isLastFinite ? magi < adjustedMax : magi <= adjustedMax) {
      return {
        partBMonthly: tier.partB * inflationFactor,
        partDMonthly: tier.partD * inflationFactor,
        partBAnnual: tier.partB * 12 * inflationFactor,
        partDAnnual: tier.partD * 12 * inflationFactor,
        totalAnnual: (tier.partB + tier.partD) * 12 * inflationFactor,
        tier: i
      };
    }
  }
  // Highest tier
  const lastTier = thresholds[thresholds.length - 1];
  return {
    partBMonthly: lastTier.partB * inflationFactor,
    partDMonthly: lastTier.partD * inflationFactor,
    partBAnnual: lastTier.partB * 12 * inflationFactor,
    partDAnnual: lastTier.partD * 12 * inflationFactor,
    totalAnnual: (lastTier.partB + lastTier.partD) * 12 * inflationFactor,
    tier: thresholds.length - 1
  };
};

// Calculate IRMAA SURCHARGE — the extra cost above the standard premium
// For married couples, each spouse 65+ pays their own surcharge
// This helper prices whatever MAGI it is handed. The projection loop hands it
// MAGI from two years earlier (the real Medicare lookback, see irmaaLookbackMAGI);
// only the first two projection years, which have no history, pass the current
// year's figure. An earlier comment here said the lookback was approximated —
// it is not, and that comment had outlived the code by several releases.
const calculateIRMAASurcharge = (magi, filingStatus, yearsFromNow = 0, inflationRate = 0.03, numMedicareEligible = 1) => {
  const irmaa = calculateIRMAA(magi, filingStatus, yearsFromNow, inflationRate);
  // Standard premium indexed by the same rate as the tier premiums above, so the
  // surcharge (tier premium − standard premium) scales consistently in nominal dollars.
  const pb = publishedFor('partB', yearsFromNow, inflationRate);
  const standardPartB = pb.table * pb.factor;
  const surchargePerPerson = Math.max(0, irmaa.partBMonthly - standardPartB) * 12 + irmaa.partDAnnual;
  return {
    surchargePerPerson: Math.round(surchargePerPerson),
    totalSurcharge: Math.round(surchargePerPerson * numMedicareEligible),
    tier: irmaa.tier,
    partBSurchargeMonthly: Math.max(0, irmaa.partBMonthly - standardPartB),
    partDSurchargeMonthly: irmaa.partDMonthly
  };
};

// Social Security Earnings Test
// Reduces SS benefits when claiming before FRA and still earning above the limit
// Returns the annual reduction in SS benefits
const calculateSSEarningsTestReduction = (earnedIncome, claimAge, fra, yearsFromNow = 0, inflationRate = 0.03) => {
  // No reduction at or after FRA
  if (claimAge >= fra) return 0;
  
  const et = publishedFor('earningsTest', yearsFromNow, inflationRate);
  
  // Check if this is the year you reach FRA (use higher limit, $1 per $3)
  const isFRAYear = Math.floor(claimAge) === Math.floor(fra);
  
  if (isFRAYear) {
    const limit = et.table.fraYear * et.factor;
    const excess = Math.max(0, earnedIncome - limit);
    return excess / 3; // $1 withheld per $3 over
  } else {
    const limit = et.table.under * et.factor;
    const excess = Math.max(0, earnedIncome - limit);
    return excess / 2; // $1 withheld per $2 over
  }
};

// Calculate Social Security benefit at different claiming ages
// ── HSA WITHDRAWALS (IRC §223(f)) ────────────────────────────────────────────
// An HSA is only tax-free to the extent it pays QUALIFIED MEDICAL EXPENSES.
// Beyond that it is ordinary income, plus a 20% additional tax before age 65.
// From 65 the penalty disappears and a non-qualified withdrawal is simply
// ordinary income — which is why an HSA is often described as becoming a
// traditional IRA at 65. It is strictly better than one, because the medical
// share stays tax-free for life.
//
// Treating the whole balance as tax-free (as this engine did) turns an HSA into
// an unlimited Roth, and the error grows with the balance: a household that
// front-loaded an HSA for decades gets a six-figure tax-free windfall that does
// not exist.
const HSA_NONQUALIFIED_PENALTY_RATE = 0.20;
const HSA_PENALTY_END_AGE = 65;

// ── IRC §121 PRIMARY RESIDENCE GAIN EXCLUSION ────────────────────────────────
// Up to $250,000 of gain on the sale of a primary residence is excluded from
// income; $500,000 for a couple filing jointly. Not inflation-indexed — the
// figures have been unchanged since the Taxpayer Relief Act of 1997, which is
// why an increasing share of long-held homes now produce taxable gain.
//
// Eligibility (ownership and use as a principal residence for 2 of the last 5
// years, and no other §121 exclusion in the prior 2 years) is not verifiable
// from anything this app stores. Marking an asset as a primary residence is the
// user asserting they qualify.
//
// Gain above the exclusion is LONG-TERM capital gain, so it stacks on ordinary
// income for the 0/15/20% brackets, counts for NIIT, and lands in MAGI — which
// is why a downsize can quietly cost two years of IRMAA surcharges on top of
// the capital gains tax itself.
// Remaining mortgage balance on an asset, `yearsFromNow` years out.
//
// Proper amortization, not linear. Real mortgages are back-loaded: early
// payments are mostly interest, so the balance drops slowly at first and then
// accelerates. Linear payoff materially understates debt through the first half
// to two-thirds of the loan.
//
//   B(t) = P x [(1+r)^N - (1+r)^t] / [(1+r)^N - 1]
//
// asset.mortgage is TODAY's outstanding balance (treated as fresh principal),
// mortgagePayoffAge is when it is fully paid, mortgageRate defaults to 6.5%.
// Extracted so a sale pays off the SAME balance the net-worth line carries --
// two implementations of this would drift and the discrepancy would surface as
// unexplained cash at the sale.
const remainingMortgageAt = (asset, myAge, yearsFromNow, pi) => {
  if (!(asset.mortgage > 0) || !asset.mortgagePayoffAge) return 0;
  if (myAge >= asset.mortgagePayoffAge) return 0;
  const N = asset.mortgagePayoffAge - pi.myAge;
  const t = yearsFromNow;
  const r = asset.mortgageRate !== undefined && asset.mortgageRate !== null ? asset.mortgageRate : 0.065;
  if (r > 0 && N > 0) {
    const factorN = Math.pow(1 + r, N);
    const factorT = Math.pow(1 + r, t);
    return Math.max(0, asset.mortgage * (factorN - factorT) / (factorN - 1));
  }
  return Math.max(0, asset.mortgage * Math.max(0, 1 - (t / N))); // r=0 -> linear
};

const SECTION_121_EXCLUSION_SINGLE = 250000;
const SECTION_121_EXCLUSION_JOINT = 500000;

const section121Exclusion = (filingStatus) =>
  filingStatus === 'married_joint' ? SECTION_121_EXCLUSION_JOINT : SECTION_121_EXCLUSION_SINGLE;

// Split an asset sale into the pieces the tax engine needs.
//   salePrice     — gross, before costs
//   costBasis     — purchase price plus improvements
//   sellingCosts  — commission and closing, which REDUCE the gain (they are
//                   added to basis in substance, not deducted separately)
//   mortgage      — paid off out of proceeds; affects cash, never the gain
// Returns { grossGain, excludedGain, taxableGain, netProceeds }.
const computeAssetSale = ({ salePrice = 0, costBasis = 0, sellingCosts = 0, mortgage = 0,
                            isPrimaryResidence = false, filingStatus = 'single' } = {}) => {
  const grossGain = Math.max(0, salePrice - sellingCosts - costBasis);
  const cap = isPrimaryResidence ? section121Exclusion(filingStatus) : 0;
  const excludedGain = Math.min(grossGain, cap);
  const taxableGain = Math.max(0, grossGain - excludedGain);
  // A loss on a personal residence is not deductible (§165(c)), and this engine
  // does not model business-asset losses either, so proceeds never go negative
  // for tax purposes — only the cash does.
  const netProceeds = salePrice - sellingCosts - mortgage;
  return { grossGain, excludedGain, taxableGain, netProceeds };
};

// ── SPOUSAL BENEFIT (42 U.S.C. 402(b)/(c)) ───────────────────────────────────
// A spouse is entitled to the GREATER of their own retired-worker benefit or a
// spousal benefit worth 50% of the higher earner's PIA. This is the difference
// between a stay-at-home spouse projecting $0 of Social Security and projecting
// half of their partner's full benefit, which for a single-earner household is
// one of the largest numbers in the whole plan.
//
// Two rules make this NOT just calculateSSBenefit(workerPia / 2, ...):
//   1. The early-claiming reduction runs on a different schedule — 25/36 of 1%
//      per month for the first 36 months before the claimant's own FRA, then
//      5/12 of 1% per month beyond. (A retired-worker benefit uses 5/9, not
//      25/36, for the first 36.) At 62 against FRA 67 that is a 35% haircut on
//      the spousal benefit versus 30% on a worker benefit.
//   2. Delayed retirement credits do NOT accrue on a spousal benefit. Waiting
//      past FRA to claim as a spouse buys nothing, which is why it caps at 50%.
//
// The 50% is of the worker's PIA, never of the worker's actual check — the
// worker claiming early or late does not change what the spouse receives.
const calculateSpousalBenefit = (workerPia, claimAge, birthYear) => {
  if (!workerPia || workerPia <= 0) return 0;
  if (claimAge < 62) return 0;
  const fra = getFullRetirementAge(birthYear);
  const base = workerPia * 0.5;
  if (claimAge >= fra) return base; // no delayed credits on the spousal portion
  const monthsEarly = Math.round((fra - claimAge) * 12);
  const reduction = monthsEarly <= 36
    ? monthsEarly * (25 / 36) / 100
    : 36 * (25 / 36) / 100 + (monthsEarly - 36) * (5 / 12) / 100;
  return base * Math.max(0, 1 - reduction);
};

const calculateSSBenefit = (pia, claimAge, birthYear) => {
  // Get Full Retirement Age (FRA) — includes pre-1943 phase-in
  const fra = getFullRetirementAge(birthYear);

  if (claimAge < 62) return 0; // Can't claim before 62
  if (claimAge > 70) claimAge = 70; // No additional credits after 70
  
  const monthsFromFRA = (claimAge - fra) * 12;
  
  let adjustmentFactor;
  if (monthsFromFRA < 0) {
    // Early claiming: reduce by 5/9 of 1% for first 36 months, 5/12 of 1% for additional months
    const monthsEarly = Math.abs(monthsFromFRA);
    if (monthsEarly <= 36) {
      adjustmentFactor = 1 - (monthsEarly * 5/9/100);
    } else {
      adjustmentFactor = 1 - (36 * 5/9/100) - ((monthsEarly - 36) * 5/12/100);
    }
  } else {
    // Delayed claiming: increase by 8% per year (2/3 of 1% per month)
    adjustmentFactor = 1 + (monthsFromFRA * 2/3/100);
  }
  
  return Math.round(pia * adjustmentFactor);
};

// Recover the PIA (the benefit at Full Retirement Age) from a benefit the user
// entered for a SPECIFIC claiming age, by inverting calculateSSBenefit's
// adjustment factor.
//
// This matters wherever the app re-prices a benefit at a different claiming age.
// A stream entered as "$2,400/mo starting at 62" is already reduced ~30%; using
// that figure AS the PIA understates every alternative the Social Security tab
// offers, because each one is then computed off a PIA that is 30% too low. The
// error is silent and always in the same direction.
const inferPiaFromBenefit = (monthlyBenefit, claimAge, birthYear) => {
  if (!(monthlyBenefit > 0)) return 0;
  // calculateSSBenefit(pia, ...) is linear in pia, so probe it with 1000 and
  // scale. That keeps the two functions inverse by construction — the reduction
  // and delayed-credit rules live in exactly one place.
  const probe = calculateSSBenefit(1000, claimAge, birthYear);
  if (!(probe > 0)) return monthlyBenefit;
  return monthlyBenefit * 1000 / probe;
};

// SECURE 2.0 RMD start age based on birth year.
// The age at which Required Minimum Distributions begin from traditional pre-tax
// retirement accounts (401k, traditional IRA, etc.). This affects:
//   1. When RMDs are forced (and their tax cost)
//   2. The natural "end" of the cheap Roth conversion window — once RMDs start,
//      they fill your tax brackets and reduce conversion opportunities
//
// History of SECURE 2.0 changes:
//   - Born before 1951: RMDs started at 70½ (pre-SECURE Act) or 72 (SECURE 1.0)
//   - Born 1951-1959:    RMDs start at 73
//   - Born 1960+:        RMDs start at 75
//
// For users born before 1951 we use 72 since most of those folks would have
// already started RMDs and aren't the primary audience for this tool.
const getRmdStartAge = (birthYear) => {
  if (!birthYear || typeof birthYear !== 'number') return 75; // Default to most generous
  if (birthYear <= 1950) return 72;
  if (birthYear <= 1959) return 73;
  return 75;
};

// Smart defaults for the Roth conversion window.
// Returns { startAge, endAge } based on retirement age and RMD start age.
//
// Rationale:
//   - START at retirement age — earned income has stopped, putting you in your
//     lowest-bracket years. Every year before retirement that you have a salary
//     is usually a poor conversion year (salary already fills your bracket).
//   - END the year before RMDs start — once RMDs hit, they're ordinary income
//     that pushes you up the bracket scale, dramatically reducing the value of
//     additional conversions. Converting during the bridge years between
//     retirement and RMDs is the textbook approach.
//
// The end age is INCLUSIVE (the engine does `myAge <= conversionEndAge`), so
// rmdStartAge - 1 means "the last full year before RMDs."
// ── INCOME STREAM COLA ───────────────────────────────────────────────────────
// COLA base for an income stream. Default: the entered amount is nominal at the
// stream's startAge (COLA compounds from start). With todaysDollars: true, the
// amount is in TODAY's dollars and COLA compounds from the current year — so a
// future-dated stream (SS from an SSA statement, future rental) is indexed
// between now and its start instead of paying today's number in future dollars.
//
// At module scope, not inside computeProjections, so any screen that prices a
// stream uses the identical rule. The (since retired) Withdrawals tab once kept
// its own copy, which drifted: it omitted the (stream.cola || 0) guard, so a
// stream saved without a COLA produced NaN and poisoned that tab's figures.
const streamColaYears = (stream, ownerAge, yearsFromNow) => {
  if (stream.todaysDollars) return yearsFromNow;
  // Standard: COLA compounds from the start age. A colaStartAge delays the first
  // adjustment — the benefit stays frozen at its start-age value until the owner
  // reaches that age (FERS pensions receive NO COLA before 62). Undefined/0 →
  // colaFrom = startAge, i.e. unchanged behavior for every non-FERS stream.
  const colaFrom = stream.colaStartAge ? Math.max(stream.startAge, stream.colaStartAge) : stream.startAge;
  return Math.max(0, ownerAge - colaFrom);
};

// Whose age drives a stream's start/end window. A 'joint' stream follows the
// PRIMARY, matching the rule in computeProjections' stream loop — exported so
// the UI cannot hold a second opinion about it. Three display sites used to read
// "anything not 'me' is the spouse", which put a joint stream's window on the
// wrong person's clock the moment joint ownership existed.
const streamOwnerAge = (stream, myAge, spouseAge) =>
  (!stream || stream.owner === 'me' || stream.owner === 'joint') ? myAge : spouseAge;

// What a stream actually pays when its owner is ownerAge, yearsFromNow from today.
// Returns 0 outside the stream's age window so callers don't repeat that test.
const streamAmountAtAge = (stream, ownerAge, yearsFromNow) => {
  if (!stream || ownerAge < stream.startAge || ownerAge > stream.endAge) return 0;
  return (stream.amount || 0) * Math.pow(1 + (stream.cola || 0), streamColaYears(stream, ownerAge, yearsFromNow));
};

// ── CONTRIBUTION LIMITS ──────────────────────────────────────────────────────
// 2026 IRS limits. Sources: Notice 2025-67 / IR-2025-111 for retirement plans,
// Rev. Proc. 2025-19 for the HSA.
//   402(g) elective deferral   $24,500  — shared across traditional AND Roth
//                                         401(k)/403(b)/457(b) for one person
//   415(c) annual additions    $72,000  — employee + employer, per employer plan
//   age-50 catch-up            $8,000
//   ages 60-63 super catch-up  $11,250  (SECURE 2.0; replaces the age-50 amount)
//   IRA (traditional + Roth)   $7,500 + $1,100 catch-up at 50+
//   HSA                        $4,400 self / $8,750 family + $1,000 at 55+
const LIMIT_402G = 24500;
const LIMIT_415C = 72000;
const LIMIT_CATCHUP_50 = 8000;
const LIMIT_CATCHUP_60_63 = 11250;
const LIMIT_IRA = 7500;
const LIMIT_IRA_CATCHUP = 1100;
const LIMIT_HSA_SELF = 4400;
const LIMIT_HSA_FAMILY = 8750;
const LIMIT_HSA_CATCHUP_55 = 1000;

const workplaceCatchUp = (age, L = contributionLimitsFor()) =>
  age >= 60 && age <= 63 ? L.catchUp60to63 : (age >= 50 ? L.catchUp50 : 0);

// SECURE 2.0 §603: from 2026, a participant whose PRIOR-YEAR FICA wages from the
// employer sponsoring the plan exceeded this threshold may only make catch-up
// contributions on a ROTH basis. Base figure $145,000 (2023 wages), indexed
// annually; $150,000 applies to 2025 wages, which is what governs 2026 catch-up
// treatment. Originally slated for 2024 and delayed by Notice 2023-62; final
// regulations landed September 2025.
//
// Two caveats the app cannot see, so the warning is worded as "check", not "wrong":
// the test is per-EMPLOYER wages rather than household or total earned income, and
// it uses FICA wages, which exclude the pre-tax deferrals themselves. The app only
// stores one salary per person, so it is used as the best available proxy.
const ROTH_CATCHUP_WAGE_THRESHOLD = 150000;

// Types that share one person's 402(g) elective-deferral limit.
const DEFERRAL_TYPES = new Set(['401k', '403b', '457b', 'roth_401k', 'roth_403b', 'roth_457b']);
// The Roth subset of those — the only place a mandated Roth catch-up may land.
const ROTH_DEFERRAL_TYPES = new Set(['roth_401k', 'roth_403b', 'roth_457b']);
const IRA_TYPES = new Set(['traditional_ira', 'roth_ira']);

// Check a WHOLE account list against the per-person limits and return an array of
// { owner, kind, amount, limit, message }.
//
// This is plan-wide on purpose. The wizard's original check looked at its own
// fixed slots one person at a time, so a deferral spread across three accounts —
// a traditional 401(k), a Roth 401(k), and a percent-mode ESOP added later on the
// Accounts tab — could each look reasonable while together breaching 402(g). That
// is a real configuration, and nothing in the app caught it.
//
// salaries: { me, spouse } current earned income, needed to size percent-mode
// contributions. Percent-mode rows are skipped when the relevant salary is 0,
// since their dollar amount cannot be known.
const checkContributionLimits = (accounts, pi, salaries = {}, year = new Date().getFullYear()) => {
  // This year's contributions, against this year's limits.
  const L = contributionLimitsFor(year);
  const out = [];
  if (!accounts || !accounts.length) return out;
  const owners = ['me', 'spouse'];
  const ageOf = (o) => o === 'spouse' ? (pi.spouseAge || 0) : (pi.myAge || 0);
  const salaryOf = (o) => (o === 'spouse' ? salaries.spouse : salaries.me) || 0;

  // Dollar contribution for a row, split into the employee and employer slices.
  const split = (a) => {
    if (a.contributionMode === 'percent') {
      const sal = salaryOf(a.owner === 'spouse' ? 'spouse' : 'me');
      if (sal <= 0) return null; // unknowable without a salary
      return {
        employee: sal * (a.employeePercent || 0),
        employer: sal * (a.employerMatchPercent || 0),
      };
    }
    const amt = a.contribution || 0;
    // 'employer' rows are all employer money; 'both' lumps the two together and
    // cannot be split, so it is counted as employee (the conservative reading for
    // a deferral check).
    return (a.contributor === 'employer') ? { employee: 0, employer: amt } : { employee: amt, employer: 0 };
  };

  for (const owner of owners) {
    if (owner === 'spouse' && pi.filingStatus !== 'married_joint' && pi.filingStatus !== 'married_separate') continue;
    const mine = accounts.filter(a => (a.owner === 'spouse' ? 'spouse' : 'me') === owner);
    if (!mine.length) continue;
    const age = ageOf(owner);
    const who = owner === 'spouse' ? "Spouse's" : 'Your';

    let deferral = 0, additions = 0, ira = 0, hsa = 0, rothDeferral = 0;
    for (const a of mine) {
      const s = split(a);
      if (!s) continue;
      if (DEFERRAL_TYPES.has(a.type)) { deferral += s.employee; additions += s.employee + s.employer;
        if (ROTH_DEFERRAL_TYPES.has(a.type)) rothDeferral += s.employee; }
      else if (IRA_TYPES.has(a.type)) ira += s.employee;
      else if (a.type === 'hsa') hsa += s.employee + s.employer;
    }

    const cu = workplaceCatchUp(age, L);
    const deferralCap = L.deferral + cu;
    const additionsCap = L.additions + cu;
    const note = cu > 0 ? ` (including the $${cu.toLocaleString()} age-${age >= 60 && age <= 63 ? '60–63 super' : '50'} catch-up)` : '';

    if (deferral > deferralCap + 1) out.push({ owner, kind: 'deferral', amount: deferral, limit: deferralCap,
      message: `${who} 401(k)/403(b)/457(b) contributions total $${Math.round(deferral).toLocaleString()}/yr, above the $${deferralCap.toLocaleString()} IRS elective-deferral limit${note}. Traditional and Roth share this one limit.` });
    if (additions > additionsCap + 1) out.push({ owner, kind: 'additions', amount: additions, limit: additionsCap,
      message: `${who} combined employee + employer workplace contributions total $${Math.round(additions).toLocaleString()}/yr, above the $${additionsCap.toLocaleString()} IRS annual-additions limit${note}.` });
    // Mandated-Roth catch-up. Only meaningful once someone is actually USING
    // catch-up room: deferrals above the $24,500 base are catch-up by definition.
    // Deferrals beyond the cap are already reported as a violation above, so the
    // catch-up actually in play is capped at the legal maximum.
    const catchUpUsed = Math.max(0, Math.min(deferral, deferralCap) - L.deferral);
    if (cu > 0 && catchUpUsed > 0 && salaryOf(owner) > L.rothCatchUpWages
        && rothDeferral < catchUpUsed - 1) {
      out.push({ owner, kind: 'roth_catchup', amount: rothDeferral, limit: catchUpUsed,
        message: `${who} catch-up contributions are $${Math.round(catchUpUsed).toLocaleString()}/yr, but only $${Math.round(rothDeferral).toLocaleString()} of ${owner === 'spouse' ? 'their' : 'your'} workplace deferrals go to a Roth account. From 2026, SECURE 2.0 requires catch-up to be Roth for anyone whose prior-year wages from that employer exceeded $${L.rothCatchUpWages.toLocaleString()} — check how your plan is set up.` });
    }

    const iraCap = L.ira + (age >= 50 ? L.iraCatchUp : 0);
    if (ira > iraCap + 1) out.push({ owner, kind: 'ira', amount: ira, limit: iraCap,
      message: `${who} IRA contributions total $${Math.round(ira).toLocaleString()}/yr, above the $${iraCap.toLocaleString()} limit. Traditional and Roth IRAs share it.` });
    // This is the INDIVIDUAL ceiling. For a married couple the family limit is
    // also the household's total (see the shared check below), so one spouse
    // alone cannot exceed it either.
    const hsaCap = (pi.filingStatus === 'married_joint' ? L.hsaFamily : L.hsaSelf) + (age >= 55 ? L.hsaCatchUp55 : 0);
    if (hsa > hsaCap + 1) out.push({ owner, kind: 'hsa', amount: hsa, limit: hsaCap,
      message: `${who} HSA contributions total $${Math.round(hsa).toLocaleString()}/yr, above the $${hsaCap.toLocaleString()} limit.` });
  }

  // §223(b)(5): spouses covered by a family HDHP share ONE family limit — it is
  // a household pool, not a cap each. Two spouses can therefore each sit under
  // their own ceiling while the household is over the only limit that is real,
  // which the per-owner loop above can never see. Only the age-55 catch-up is
  // individual, so it adds to the household total once per person over 55.
  if (pi.filingStatus === 'married_joint') {
    let household = 0;
    for (const a of accounts) {
      if (a.type !== 'hsa') continue;
      const s = split(a);
      if (s) household += s.employee + s.employer;
    }
    const cap = L.hsaFamily
      + ((pi.myAge || 0) >= 55 ? L.hsaCatchUp55 : 0)
      + ((pi.spouseAge || 0) >= 55 ? L.hsaCatchUp55 : 0);
    if (household > cap + 1) out.push({ owner: 'household', kind: 'hsa_family', amount: household, limit: cap,
      message: `Your household's HSA contributions total $${Math.round(household).toLocaleString()}/yr, above the $${cap.toLocaleString()} family limit. A married couple under family coverage shares one HSA limit between them — it is not $${L.hsaFamily.toLocaleString()} each — though anyone 55 or older adds their own $${L.hsaCatchUp55.toLocaleString()} catch-up on top.` });
  }
  return out;
};

// ── REAL vs NOMINAL DOLLARS ──────────────────────────────────────────────────
// The engine works in NOMINAL dollars: every projected figure is in the dollars
// of its own year. User inputs like desiredRetirementIncome are in TODAY's
// dollars. Mixing the two has been the most repeated bug in this codebase — a
// today's-dollar spend divided by a future portfolio produced a 6.7% withdrawal
// rate displayed as 1.5%, and the same shape of error appeared in the Stress
// Test header, the setup preview, the Monte Carlo percentiles, Coast FIRE and
// the withdrawal-strategy comparison.
//
// These three primitives exist so the conversion is named at every call site
// instead of being open-coded (and mis-coded) again.

// Growth net of inflation. Note this is the Fisher ratio, not `nominal -
// inflation`: at 7% and 3% the true real return is 3.88%, not 4%. Small per year,
// ~2% of the answer over 20 years.
const realReturn = (nominalReturn, inflationRate) =>
  ((1 + (nominalReturn || 0)) / (1 + (inflationRate || 0))) - 1;

// Carry a today's-dollar amount forward to the dollars of the year the household
// is `atAge`. Compounds from `currentAge` — the same epoch computeProjections
// uses (yearsFromNow = 0 at the current age), which is the detail the withdrawal
// tab got wrong by compounding from the retirement age instead.
const inflateToAge = (amountToday, currentAge, atAge, inflationRate) =>
  (amountToday || 0) * Math.pow(1 + (inflationRate || 0), Math.max(0, (atAge || 0) - (currentAge || 0)));

// Inverse: express a figure from the year the household is `atAge` in today's
// dollars, so it can be compared with a user input or another deflated figure.
const deflateToToday = (amountAtAge, currentAge, atAge, inflationRate) =>
  (amountAtAge || 0) / Math.pow(1 + (inflationRate || 0), Math.max(0, (atAge || 0) - (currentAge || 0)));

// ── COAST FIRE ───────────────────────────────────────────────────────────────
// The balance you need TODAY for growth alone — no further contributions — to
// fund retirement. Everything here is in TODAY's dollars, discounted at the REAL
// return, which is the only internally consistent way to state it and the form a
// user can actually judge against their current balance.
//
// The previous version mixed all three bases at once: it subtracted a nominal
// at-retirement guaranteed income from a today's-dollar spend, took 25x of the
// result as a FUTURE portfolio target, then discounted that real target at the
// NOMINAL return. Each step pushed the answer the same way, so the reported
// coast number was far too low and the progress bar far too flattering.
const coastFire = ({
  spendingToday = 0,
  guaranteedIncomeToday = 0,
  yearsToRetirement = 0,
  nominalReturn = 0.07,
  inflationRate = 0.03,
  withdrawalRate = 0.04,
} = {}) => {
  const portfolioSpendingToday = Math.max(0, spendingToday - guaranteedIncomeToday);
  const targetToday = withdrawalRate > 0 ? portfolioSpendingToday / withdrawalRate : 0;
  const rr = realReturn(nominalReturn, inflationRate);
  // A real return of exactly -100% would divide by zero; clamp just above it.
  const growth = Math.pow(1 + Math.max(-0.9999, rr), Math.max(0, yearsToRetirement));
  return {
    portfolioSpendingToday,
    targetToday: Math.round(targetToday),
    realReturn: rr,
    coastNumberToday: Math.round(targetToday / growth),
  };
};

// ── SETUP ESTIMATES ──────────────────────────────────────────────────────────
// Benchmarks the Guided Setup uses to fill a number the user doesn't have to
// hand. The point is to get someone to a working plan instead of losing them at
// a field they can't answer — so every one of these is a published, citable
// median or rule of thumb, NOT a guess, and the UI tags any value it fills so
// the user knows to replace it.
//
// They live in the engine (not the wizard) so the test suite can pin them and so
// the citation sits next to the number.

// Fidelity's savings-milestone ladder: total retirement savings as a multiple of
// CURRENT salary, by age. Interpolated between the published anchors, flat
// outside them. This is a whole-household retirement total, not a per-account
// figure — the wizard divides it across the accounts the user actually has.
const SAVINGS_MULTIPLE_BY_AGE = [
  { age: 30, x: 1 }, { age: 35, x: 2 }, { age: 40, x: 3 }, { age: 45, x: 4 },
  { age: 50, x: 6 }, { age: 55, x: 7 }, { age: 60, x: 8 }, { age: 67, x: 10 },
];

const savingsMultipleForAge = (age) => {
  const pts = SAVINGS_MULTIPLE_BY_AGE;
  if (!(age > 0)) return 0;
  if (age <= pts[0].age) return pts[0].x;
  if (age >= pts[pts.length - 1].age) return pts[pts.length - 1].x;
  for (let i = 1; i < pts.length; i++) {
    if (age <= pts[i].age) {
      const a = pts[i - 1], b = pts[i];
      return a.x + (b.x - a.x) * ((age - a.age) / (b.age - a.age));
    }
  }
  return pts[pts.length - 1].x;
};

// Typical employee deferral rate. Vanguard's "How America Saves" has reported
// participant deferrals a little over 7% for years; 8% is the round figure in
// that range. Deliberately not 10% — an optimistic default would flatter the
// projection of the very users who need it to be honest.
const TYPICAL_DEFERRAL_RATE = 0.08;

// The most common employer formula is 50% of pay deferred up to 6%, i.e. 3% of
// salary once the employee defers at least 6%.
const TYPICAL_MATCH_RATE = 0.03;

// Social Security replaces roughly 40% of pre-retirement earnings for a median
// worker claiming at full retirement age (SSA). Capped by the maximum benefit.
const SS_REPLACEMENT_RATE = 0.40;
const SS_MAX_ANNUAL_AT_FRA = 45600;

// Estimated total retirement savings for a household, in today's dollars.
const estimateRetirementSavings = (age, householdSalary) =>
  Math.max(0, Math.round(savingsMultipleForAge(age) * (householdSalary || 0) / 1000) * 1000);

// Estimated annual Social Security benefit at full retirement age.
const estimateAnnualSocialSecurity = (salary) => {
  if (!(salary > 0)) return 0;
  return Math.round(Math.min(salary * SS_REPLACEMENT_RATE, SS_MAX_ANNUAL_AT_FRA) / 600) * 600;
};

// ── PLANNING HORIZON ─────────────────────────────────────────────────────────
// How many projection years a plan needs. `legacyAge` means "plan until this
// age" — and for a married household that has to hold for BOTH people, not just
// the primary. Anchoring on myAge alone silently truncated the plan whenever the
// spouse was younger: a 70-year-old with a 55-year-old spouse and legacyAge 90
// got 21 years, leaving the spouse's last 15 years (ages 75-90) unmodelled,
// including every dollar the portfolio still had to cover.
//
// Returns the number of years AFTER the current one, so a projection has
// getPlanningHorizonYears(pi) + 1 rows (survivor modeling may end it earlier,
// once both spouses have died).
// A second way the same truncation happened: with survivor modelling on, deaths
// are scheduled at each person's LIFE EXPECTANCY, which is a separate input from
// legacyAge. Set legacyAge 85 with a spouse expected to reach 87 and the
// projection stopped with the widow still alive — her last two years, and every
// dollar of spending in them, simply absent. legacyAge is where you measure the
// legacy; it cannot also be allowed to cut a life short.
//
// Extending is self-limiting: the projection already stops the year both spouses
// have died, so a longer horizon adds rows only while someone is still alive.
// Capped at MAX_AGE so an implausible life-expectancy entry cannot run away.
// ── WHO OUTLIVES WHOM ────────────────────────────────────────────────────────
// Survivor modelling needs two answers: when the first of a couple dies, and
// how long the survivor's money has to last. The life expectancies answer the
// first — who is likely to go first, and roughly when. But they are averages:
// for a couple both 65, the chance at least one is still alive at 87 is 64%,
// and at 95 it is 19% (this file's mortality table). Ending the projection at
// the second life expectancy stopped testing the money exactly where most
// survivors still need it, and quietly overrode "Plan through age" — the
// default plan was judged to 87 while the reader had asked for 95.
//
// So the survivor is planned through the planning age (legacyAge, in their own
// years, as getPlanningHorizonYears counts it) whenever their own life
// expectancy is shorter. The first death is unchanged. A missing life
// expectancy means that person is never modelled as dying, as before.
// Monte Carlo's drawn lifespans are used as drawn (opts.lifespansDrawn).
const lifeExpOrNever = (v) => (Number.isFinite(v) ? v : Infinity);
// 'me' or 'spouse': whoever is expected to live longer, counted in calendar
// years from now (not in ages, which differ between spouses). A tie goes to
// 'me', the convention the long-term-care stress case has always used.
const survivorOf = (pi = {}) => {
  const mine = lifeExpOrNever(pi.myLifeExpectancy) - (pi.myAge || 0);
  const theirs = lifeExpOrNever(pi.spouseLifeExpectancy) - (pi.spouseAge || 0);
  return theirs > mine ? 'spouse' : 'me';
};
const plannedLifespans = (pi = {}) => {
  if (!(pi.survivorModelEnabled && pi.filingStatus === 'married_joint')) return pi;
  const planAge = pi.legacyAge;
  if (!Number.isFinite(planAge)) return pi;
  const key = survivorOf(pi) === 'spouse' ? 'spouseLifeExpectancy' : 'myLifeExpectancy';
  return lifeExpOrNever(pi[key]) >= planAge ? pi : { ...pi, [key]: planAge };
};
// The chance someone now `age` is alive at `toAge`, from the mortality table.
const chanceAliveAt = (age, toAge) => {
  let p = 1;
  for (let a = Math.floor(age); a < toAge; a++) p *= (1 - mortalityQx(a));
  return p;
};
// The chance that at least one of the household is alive when each reaches
// `toAge` in their own years — the question "how long must the money last"
// actually asks. Population averages (see MORTALITY_QX): a household with a
// reason to expect longer or shorter lives should read it as a guide.
const householdChanceAliveAt = (pi = {}, toAge) => {
  const mine = chanceAliveAt(pi.myAge || 0, toAge);
  if (pi.filingStatus !== 'married_joint' || !Number.isFinite(pi.spouseAge)) return mine;
  return 1 - (1 - mine) * (1 - chanceAliveAt(pi.spouseAge, toAge));
};

const getPlanningHorizonYears = (pi) => {
  const legacyAge = pi.legacyAge || MAX_AGE;
  const isMarried = pi.filingStatus === 'married_joint';
  let years = legacyAge - pi.myAge;
  if (isMarried && typeof pi.spouseAge === 'number') {
    years = Math.max(years, legacyAge - pi.spouseAge);
  }
  // Mirrors the engine's own survivorEnabled condition — life expectancy only
  // drives behaviour, and can only strand a living person, when this is on.
  if (pi.survivorModelEnabled && isMarried) {
    const cover = (lifeExp, currentAge) => {
      if (typeof lifeExp !== 'number' || typeof currentAge !== 'number') return;
      years = Math.max(years, Math.min(lifeExp, MAX_MODELED_AGE) - currentAge);
    };
    cover(pi.myLifeExpectancy, pi.myAge);
    cover(pi.spouseLifeExpectancy, pi.spouseAge);
  }
  return Math.max(0, years);
};

const getDefaultRothConversionWindow = (personalInfo) => {
  const retirementAge = personalInfo?.myRetirementAge ?? 65;
  const rmdAge = getRmdStartAge(personalInfo?.myBirthYear);
  return {
    startAge: retirementAge,
    endAge: rmdAge - 1,
  };
};

// ── WHOSE SALARY IS IT ───────────────────────────────────────────────────────
// A percent-of-salary contribution needs to know the owner's pay, and a stream
// owned 'joint' belongs to the household rather than to either person. The
// projection loop already has a rule for that — split it evenly while both are
// living, and give it entirely to the survivor afterwards — but the UI had its
// own filter that simply tested `stream.owner === owner` and dropped joint
// earned income on the floor. So the engine sized an 8%-of-pay deferral off a
// salary the Accounts tab said was zero, and the two disagreed with nothing on
// screen to say which was right.
//
// This is the rule, exported, so there is one of it. Survivor state is a
// parameter because the caller in the UI is always asking about today, when
// both are alive, while the loop asks about a particular projected year.
const earnedIncomeByOwner = (streams, { primaryAlive = true, spouseAlive = true } = {}) => {
  const out = { me: 0, spouse: 0 };
  (streams || []).forEach(s => {
    if (!s || s.type !== 'earned_income') return;
    const amount = s.amount || 0;
    // An individually-owned salary stops when its owner does. Handling only the
    // joint split and leaving this out would have made the helper right for the
    // UI (where both are always alive) and quietly wrong for any caller asking
    // about a projected year — a third version of the same rule, which is the
    // thing this function exists to prevent.
    if (s.owner === 'me' && !primaryAlive) return;
    if (s.owner === 'spouse' && !spouseAlive) return;
    if (s.owner === 'joint') {
      const living = (primaryAlive ? 1 : 0) + (spouseAlive ? 1 : 0);
      if (living === 2) { out.me += amount / 2; out.spouse += amount / 2; }
      else if (primaryAlive) out.me += amount;
      else out.spouse += amount;
    } else if (s.owner === 'spouse') out.spouse += amount;
    else out.me += amount;
  });
  return out;
};

// ── END-OF-PLAN ROW LOOKUP ───────────────────────────────────────────────────
// The row to measure terminal wealth on. A plain `find(p => p.myAge === age)`
// is not safe: with survivor modeling on, the projection STOPS the year both
// spouses have died (see the `break` at the end of computeProjections), so any
// legacyAge past both life expectancies matches nothing. Callers that treated
// the miss as "portfolio is zero" silently ranked every scenario as a tie —
// which is exactly what the SS claiming grid did before this existed.
//
// Falling back to the last row means "measure at the end of the plan, whenever
// that turned out to be". Returns null only for an empty projection.
const rowAtOrLast = (proj, age) => {
  if (!proj || proj.length === 0) return null;
  return proj.find(p => p.myAge === age) || proj[proj.length - 1];
};

// ── SS RE-INDEXATION UNDER STOCHASTIC INFLATION ──────────────────────────────
// The engine grows each income stream by its own fixed `stream.cola`, which is
// independent of the inflation used for expenses. Under a stochastic-inflation
// simulation that combination is actively wrong for Social Security: a
// high-inflation draw would raise the household's costs while pinning SS to its
// baseline COLA, modelling the one CPI-indexed asset in the plan as
// inflation-EXPOSED. Delayed claiming would then look worst in exactly the
// scenarios where it is worth most — the sign of the hedge, backwards.
//
// This rescales SS COLA to a run's drawn inflation while preserving the stream's
// real spread against baseline: a stream entered at exactly the inflation rate
// stays fully indexed, one entered below it stays proportionally behind.
//
// ONLY social_security. Its CPI indexation is statutory (42 U.S.C. 415(i)); a
// fixed-nominal pension must keep its nominal value and lose real value, which
// is what leaving its cola untouched already does. Passing drawnInflation equal
// to baseInflation is a no-op, as is a non-positive baseline.
const reindexSSForInflation = (streams, baseInflation, drawnInflation) => {
  if (!Array.isArray(streams)) return streams;
  if (!(baseInflation > -1) || drawnInflation === baseInflation) return streams;
  return streams.map(s => {
    if (!s || s.type !== 'social_security') return s;
    const realSpread = (1 + (s.cola || 0)) / (1 + baseInflation) - 1;
    return { ...s, cola: (1 + realSpread) * (1 + drawnInflation) - 1 };
  });
};

// ── CLAIMING-SCENARIO ORDERING ───────────────────────────────────────────────
// Sort comparator for the Social Security grid: best scenario first.
//
//   1. Does the plan run dry at all, and if so how late? A plan that survives
//      beats one that does not, whatever the balances say. Terminal wealth alone
//      cannot make this distinction — every depleted plan ends at $0 and ties,
//      so the ranking among them was previously decided by array order.
//   2. After-tax terminal wealth. Claiming ages differ in how hard they drain
//      pre-tax accounts during the bridge years, so equal RAW balances can mean
//      unequal spendable wealth.
//
// Shared by the worker and the UI so the ranking and the winner tiles cannot
// disagree about what "best" means.
const compareClaimingScenarios = (a, b) => {
  const aDry = a.depletionAge ?? Infinity;
  const bDry = b.depletionAge ?? Infinity;
  if (aDry !== bDry) return bDry - aDry;                     // later / never first
  return (b.afterTaxAtLegacy || 0) - (a.afterTaxAtLegacy || 0);
};

// ── WHAT A ROTH CONVERSION ACTUALLY COSTS ────────────────────────────────────
// Differences two projections to price a conversion, and says WHERE the cost
// came from. The headline number routinely lands well above the bracket the
// conversion nominally sits in, and without a breakdown that reads like a bug
// rather than the several real effects it is:
//
//   • Social Security torpedo — a conversion dollar drags up to $0.85 of SS into
//     taxability (Pub 915 combined income), so a 22% dollar can cost ~40%.
//   • Capital gains stacking — ordinary income pushes LTCG from 0% to 15% to 20%.
//   • IRMAA — a step function, per person, charged TWO YEARS LATER.
//   • NIIT — 3.8% once MAGI crosses the threshold.
//   • Senior deduction phaseout — the 2025-2028 OBBBA 6% phaseout.
//   • State tax, and the tax on any withdrawal taken to pay the tax.
//   • Lost ACA premium subsidy, which is NOT a tax and so is absent from
//     totalTax, but is money out the door all the same. Pre-65 it can exceed the
//     income tax on the conversion outright.
//
// ── THE TWO-YEAR IRMAA LAG ──────────────────────────────────────────────────
// This is the part that is easy to get wrong. Year Y's surcharge is fixed by
// year Y−2 MAGI (see the irmaaLookbackMAGI logic in computeProjections), so the
// IRMAA a conversion causes shows up two rows later. Charging the conversion for
// the surcharge sitting in ITS OWN year would attribute a cost created two years
// earlier, and would miss the cost it actually creates — for a single isolated
// conversion, that means missing the IRMAA hit entirely.
//
// So the same-year surcharge is REMOVED from the same-year tax delta (it is
// already inside totalTax) and the year Y+2 surcharge is added in its place.
// For a steady multi-year conversion the two are nearly equal and this reduces
// to the obvious answer; for a one-off it is the difference between pricing
// IRMAA and ignoring it.
//
// Pass full projections; the function finds the rows it needs. Returns null when
// nothing was converted — a $0 conversion has no rate, and reporting 0% would
// read as "free" rather than "did not happen".
const conversionCostComponents = (withProj, withoutProj, age, convertedAmount) => {
  if (!(convertedAmount > 0) || !withProj || !withoutProj) return null;
  const w = withProj.find(p => p.myAge === age);
  const o = withoutProj.find(p => p.myAge === age);
  if (!w || !o) return null;

  const d = (row, other, field) => (row[field] || 0) - (other[field] || 0);

  // Same-year IRMAA is stripped out; it belongs to a conversion two years back.
  const sameYearIrmaa = d(w, o, 'irmaaSurcharge');
  const taxDeltaExIrmaa = d(w, o, 'totalTax') - sameYearIrmaa;

  // The surcharge this conversion causes, two years on. When the plan does not
  // reach that year (conversion near the end of the horizon) there is no row and
  // the cost genuinely never lands.
  const wLag = withProj.find(p => p.myAge === age + 2);
  const oLag = withoutProj.find(p => p.myAge === age + 2);
  const irmaaDelta = (wLag && oLag) ? d(wLag, oLag, 'irmaaSurcharge') : 0;

  // Subsidy LOST is a positive cost, hence the reversed subtraction.
  const acaSubsidyLost = (o.acaSubsidy || 0) - (w.acaSubsidy || 0);

  const federalDelta = d(w, o, 'federalTax');
  const stateDelta = d(w, o, 'stateTax');
  const ficaDelta = d(w, o, 'ficaTax');
  const totalCost = taxDeltaExIrmaa + irmaaDelta + acaSubsidyLost;

  // ── WHY THE FEDERAL NUMBER EXCEEDS THE BRACKET ────────────────────────────
  // "I am in the 22% bracket, so why does this say 35%?" is the single most
  // common thing to ask of this figure, and a total cannot answer it. The
  // federal delta is separated into the four things that actually move it, by
  // adding one at a time to the same bracket walk the engine uses:
  //
  //   ordinary   the conversion taxed at the brackets it climbs through. This is
  //              usually BELOW the headline bracket, because filling TO the top
  //              of 22% taxes the early dollars at 10% and 12%.
  //   ssTorpedo  Social Security dragged into taxability by the conversion
  //              (Pub 915 combined income). Budgeting for the torpedo in
  //              spending does not remove it from the cost of the next dollar.
  //   deduction  the OBBBA senior deduction phasing out at 6 cents per dollar of
  //              MAGI, per person. New for 2025-2028 and easy to miss entirely.
  //   preferential  capital gains pushed up a rate by the conversion stacking
  //              beneath them, plus any NIIT it triggers.
  //
  // Residual arithmetic lands in `preferential` rather than being hidden, so the
  // four parts always sum to federalDelta exactly.
  const fs = w.filingStatus || o.filingStatus || 'married_joint';
  const idx = (w.year || BASE_TAX_YEAR) - BASE_TAX_YEAR;
  const infl = 0.03;
  const ordinaryOf = (r) => Math.max(0,
    (r.taxableIncome || 0) - (r.realizedCapitalGains || 0) - (r.federalDeduction || 0));
  const T = (x) => federalTaxOnTaxableIncome(x, fs, idx, infl);
  const ordBase = ordinaryOf(o);
  const ssExtra = (w.taxableSS || 0) - (o.taxableSS || 0);
  const deductionLost = (o.federalDeduction || 0) - (w.federalDeduction || 0);

  // ── THE GROSS-UP, WHICH USED TO HIDE IN THE RESIDUAL ──────────────────────
  // Unless the conversion tax is paid from a taxable account, the plan withdraws
  // MORE pre-tax money to pay it — and that withdrawal is ordinary income too,
  // which is itself taxed. On a large conversion this is the second-biggest
  // component: converting $197,274 raised ordinary income by $286,076, and the
  // missing $88,802 was the draw that funded the tax bill.
  //
  // The bracket walk below only ever climbed `convertedAmount`, so the tax on
  // that draw fell into the residual — which is labelled "capital gains and
  // NIIT". It was the single largest thing standing between the quoted rate and
  // a reader able to reproduce it, and it was filed under the wrong name.
  const taxDrawOrdinary = Math.max(0,
    (ordinaryOf(w) - ordBase) - convertedAmount - ssExtra - deductionLost);

  let acc = ordBase;
  const step = (add) => { const before = T(acc); acc += add; return T(acc) - before; };
  const ordinaryCost = step(convertedAmount);
  const taxDrawCost = step(taxDrawOrdinary);
  const ssTorpedoCost = step(ssExtra);
  const deductionCost = step(deductionLost);
  const preferentialCost = federalDelta - ordinaryCost - taxDrawCost - ssTorpedoCost - deductionCost;

  const pct = (n) => n / convertedAmount;
  return {
    converted: convertedAmount,
    federalDelta, stateDelta, ficaDelta, irmaaDelta, acaSubsidyLost,
    // Federal broken into its causes; these four sum to federalDelta.
    federalBreakdown: {
      ordinary: ordinaryCost,
      // Tax on the pre-tax withdrawal taken to PAY the conversion tax. Zero when
      // rothConversionTaxSource is 'brokerage', which is exactly why that setting
      // is the biggest single lever on this rate.
      taxDraw: taxDrawCost,
      taxDrawOrdinary,
      ssTorpedo: ssTorpedoCost,
      deductionPhaseout: deductionCost,
      preferential: preferentialCost,
      ssMadeTaxable: ssExtra,
      deductionLost,
      // The share of benefits taxable before and after. When the plan's own
      // spending already drives SS to the 85% statutory ceiling, the conversion
      // makes none of it newly taxable and ssTorpedo is exactly zero — this pair
      // is what lets a reader confirm that rather than take it on trust.
      ssTaxableShareBefore: (o.socialSecurity || 0) > 0 ? (o.taxableSS || 0) / o.socialSecurity : null,
      ssTaxableShareAfter: (w.socialSecurity || 0) > 0 ? (w.taxableSS || 0) / w.socialSecurity : null,
    },
    // Income tax only, no surcharge, no subsidy — comparable to a bracket.
    taxDeltaExIrmaa,
    // What totalTax alone would have said, kept so the UI can show the gap.
    taxOnlyRate: pct(d(w, o, 'totalTax')),
    totalCost,
    rate: pct(totalCost),
    // Same figures as rate contributions, so a stacked breakdown sums to `rate`.
    ratePoints: {
      incomeTax: pct(taxDeltaExIrmaa),
      irmaa: pct(irmaaDelta),
      aca: pct(acaSubsidyLost),
    },
    // The same split expressed as rate points, so a stacked explanation of the
    // headline percentage adds up to it.
    federalRatePoints: {
      ordinary: pct(ordinaryCost),
      taxDraw: pct(taxDrawCost),
      ssTorpedo: pct(ssTorpedoCost),
      deductionPhaseout: pct(deductionCost),
      preferential: pct(preferentialCost),
      state: pct(stateDelta),
    },
  };
};

// ── SHOW THE MATH ────────────────────────────────────────────────────────────
// conversionCostComponents answers "what does a converted dollar cost"; this
// answers "prove it". Every figure the rate is built from, in the order it is
// used, with the two projections side by side and the arithmetic written out —
// so a reader can add it up on paper and get the same number, or find the line
// where their expectation and the engine part company.
//
// The reconciliation checks are the point. A decomposition that does not sum to
// the total it decomposes is worse than no decomposition, and these assert it in
// the output rather than in a comment: if `ok` is ever false the UI shows a
// failure instead of a confident wrong number.
const conversionCostAudit = (withProj, withoutProj, age, convertedAmount) => {
  const c = conversionCostComponents(withProj, withoutProj, age, convertedAmount);
  if (!c) return null;
  const w = withProj.find(p => p.myAge === age);
  const o = withoutProj.find(p => p.myAge === age);
  const wLag = withProj.find(p => p.myAge === age + 2) || null;
  const oLag = withoutProj.find(p => p.myAge === age + 2) || null;

  const snap = (r) => !r ? null : {
    year: r.year, myAge: r.myAge,
    // Ordinary taxable income is the base the bracket walk runs on: AGI less
    // preferential income less the deduction. Spelled out because it is the one
    // figure a reader cannot look up on any screen.
    agi: Math.round(r.taxableIncome || 0),
    preferential: Math.round((r.realizedCapitalGains || 0) + (r.brokerageDividends || 0)),
    deduction: Math.round(r.federalDeduction || 0),
    ordinaryTaxable: Math.round(Math.max(0, (r.taxableIncome || 0)
      - (r.realizedCapitalGains || 0) - (r.federalDeduction || 0))),
    socialSecurity: Math.round(r.socialSecurity || 0),
    taxableSS: Math.round(r.taxableSS || 0),
    magi: Math.round(r.magi || 0),
    federalTax: Math.round(r.federalTax || 0),
    stateTax: Math.round(r.stateTax || 0),
    irmaa: Math.round(r.irmaaSurcharge || 0),
    acaSubsidy: Math.round(r.acaSubsidy || 0),
    totalTax: Math.round(r.totalTax || 0),
  };

  const fb = c.federalBreakdown;
  const money = (n) => Math.round(n);
  const steps = [
    { key: 'ordinary', kind: 'component', label: 'Federal tax on the converted dollars',
      detail: `The conversion climbs the brackets from $${snap(o).ordinaryTaxable.toLocaleString()} of ordinary taxable income. Filling TO a bracket taxes the early dollars lower, so this is usually below the headline rate.`,
      amount: money(fb.ordinary) },
    { key: 'taxDraw', kind: 'component', label: 'Tax on the withdrawal that pays the tax',
      detail: fb.taxDrawOrdinary > 0
        ? `Paying the conversion tax from pre-tax money means withdrawing $${money(fb.taxDrawOrdinary).toLocaleString()} MORE, and that withdrawal is ordinary income too. Setting the conversion tax source to a taxable account removes this line entirely — it is the largest single lever on this rate.`
        : 'Nothing: the conversion tax is not being funded by an additional pre-tax withdrawal.',
      amount: money(fb.taxDraw) },
    { key: 'ssTorpedo', kind: 'component', label: 'Social Security dragged into tax',
      detail: fb.ssMadeTaxable > 0
        ? `The conversion raises provisional income, making $${money(fb.ssMadeTaxable).toLocaleString()} more of your benefit taxable — taxed on top of the conversion itself.`
        : (fb.ssTaxableShareBefore !== null && fb.ssTaxableShareBefore >= 0.8499
            ? 'Nothing: 85% of your benefit is already taxable, the statutory ceiling, so the conversion cannot drag in more.'
            : 'Nothing: the conversion does not push provisional income past a §86 threshold this year.'),
      amount: money(fb.ssTorpedo) },
    { key: 'deductionPhaseout', kind: 'component', label: 'Senior deduction phased out',
      detail: fb.deductionLost > 0
        ? `Higher MAGI phases out $${money(fb.deductionLost).toLocaleString()} of the OBBBA senior deduction (6¢ per dollar, per person), which is income that becomes taxable.`
        : 'Nothing: your deduction is unchanged at this income.',
      amount: money(fb.deductionPhaseout) },
    { key: 'preferential', kind: 'component', label: 'Capital gains pushed up, and NIIT',
      detail: 'Ordinary income stacks BENEATH preferential income, so a conversion can push gains from 0% to 15% (or 15% to 20%) and can cross the §1411 net investment income threshold. Any residual arithmetic lands here so the parts sum exactly.',
      amount: money(fb.preferential) },
    { key: 'federalSubtotal', kind: 'subtotal', label: 'Federal tax difference',
      detail: 'The five lines above, and the difference between the two projections\' federal tax.',
      amount: money(c.federalDelta) },
    { key: 'state', kind: 'component', label: 'State tax difference',
      detail: 'Your state\'s own schedule applied to the same extra income.',
      amount: money(c.stateDelta) },
    { key: 'irmaa', kind: 'component', label: `Medicare IRMAA surcharge${wLag ? `, landing at age ${age + 2}` : ''}`,
      detail: wLag
        ? `IRMAA is set from MAGI two years earlier, so THIS year's conversion shows up on the ${wLag.year} premium. The surcharge sitting in ${w.year} belongs to a conversion two years back and is deliberately excluded.`
        : 'The plan does not reach the year this surcharge would land in, so it never costs anything.',
      amount: money(c.irmaaDelta) },
    { key: 'aca', kind: 'component', label: 'ACA premium subsidy lost',
      detail: c.acaSubsidyLost !== 0
        ? 'Marketplace credits fall as MAGI rises. This is real money out of pocket and appears in no tax total.'
        : 'Nothing: no marketplace coverage in this year, or the subsidy is unchanged.',
      amount: money(c.acaSubsidyLost) },
    { key: 'total', kind: 'total', label: 'Total cost of converting',
      detail: `Everything above, for $${money(convertedAmount).toLocaleString()} converted.`,
      amount: money(c.totalCost) },
  ];

  // Anything that must hold for the number to be trustworthy, checked here so a
  // drift shows up as a failed check instead of a plausible-looking rate.
  const near = (a, b, tol = 1.5) => Math.abs(a - b) <= tol;
  const partsSum = fb.ordinary + fb.taxDraw + fb.ssTorpedo + fb.deductionPhaseout + fb.preferential;
  const totalSum = c.federalDelta + c.stateDelta + c.irmaaDelta + c.acaSubsidyLost;
  const checks = [
    { label: 'The five federal parts sum to the federal difference',
      expected: money(c.federalDelta), actual: money(partsSum), ok: near(partsSum, c.federalDelta) },
    { label: 'Federal + state + IRMAA + ACA sums to the total cost',
      expected: money(c.totalCost), actual: money(totalSum), ok: near(totalSum, c.totalCost) },
    { label: 'Total cost divided by the amount converted is the quoted rate',
      expected: c.rate, actual: c.totalCost / convertedAmount,
      ok: near((c.totalCost / convertedAmount) * 1e6, c.rate * 1e6, 2) },
  ];

  return {
    year: w.year, myAge: age, converted: money(convertedAmount),
    withConversion: snap(w), withoutConversion: snap(o),
    lag: wLag && oLag ? { withConversion: snap(wLag), withoutConversion: snap(oLag) } : null,
    steps, checks,
    rate: c.rate,
    taxOnlyRate: c.taxOnlyRate,
    bracket: topMarginalBracket(snap(o).ordinaryTaxable,
      w.filingStatus || 'married_joint', (w.year || BASE_TAX_YEAR) - BASE_TAX_YEAR, 0.03),
    components: c,
  };
};

// Top statutory federal bracket a given taxable income reaches, as a decimal.
// The reference line the all-in cost is compared against — the number most
// people have in mind when they say "my tax rate". Brackets inflate with the
// same factor the tax calculator uses, so the comparison stays honest in future
// years rather than drifting against unindexed 2026 thresholds.
const topMarginalBracket = (taxableIncome, filingStatus, yearsFromNow = 0, inflationRate = 0.03) => {
  const brackets = bracketsFor(FEDERAL_TAX_BRACKETS_2026[filingStatus] ? filingStatus : 'single', yearsFromNow, inflationRate);
  const income = Math.max(0, taxableIncome || 0);
  let rate = brackets[0].rate;
  for (const b of brackets) {
    if (income >= Math.round(b.min)) rate = b.rate;
    else break;
  }
  return rate;
};

// ── SEQUENCE-RISK-ADJUSTED SCORING ───────────────────────────────────────────
// Ranking Roth strategies on after-tax legacy alone quietly rewards paying an
// enormous tax bill in the first years of retirement, because on a smooth return
// path that bill always pays for itself. Real return paths are not smooth, and
// the first decade is the one that decides the plan: a large conversion tax
// funded by portfolio withdrawals during a falling market sells assets cheap and
// permanently removes the shares that would have carried the recovery. The
// point-estimate legacy figure cannot see any of that.
//
// So the balanced score does not penalise early tax with a fudge factor. It runs
// the same strategy through a bad early sequence and asks what actually happens.
// A strategy that survives both paths is genuinely better than one that only
// wins on the smooth one, and the difference between its two legacy figures IS
// its sequence risk, measured rather than assumed.
//
// The sequence is the dot-com opening: three consecutive down years starting the
// year of retirement, then recovery. It is the canonical early-retirement
// disaster, it is a real path the market took, and it lands exactly where a
// conversion programme would be at its most exposed.
const SEQUENCE_RISK_RETURNS = [-0.091, -0.119, -0.221, 0.287, 0.109];

// The window over which early tax is most dangerous. Ten years is the span the
// sequence-of-returns literature treats as decisive, and it is long enough to
// cover a typical bridge-year conversion programme.
const SEQUENCE_RISK_YEARS = 10;

// yearOverrides that replay a bad sequence starting at retirement, then hold the
// plan's own assumptions. Indexed by yearsFromNow, matching computeProjections.
const sequenceRiskOverrides = (pi, { horizonYears, returns = SEQUENCE_RISK_RETURNS } = {}) => {
  const startOffset = Math.max(0, (pi.myRetirementAge || 0) - (pi.myAge || 0));
  const n = Math.max(1, horizonYears || (getPlanningHorizonYears(pi) + 1));
  const out = new Array(n).fill(null);
  returns.forEach((r, i) => {
    const slot = startOffset + i;
    if (slot < n) out[slot] = { marketReturn: r, inflation: pi.inflationRate ?? 0.03 };
  });
  return out;
};

// Tax paid inside the sequence-risk window, and — the figure that actually
// matters — how much of the retirement-date portfolio it consumed. A $200,000
// tax bill is a rounding error against $5M and an emergency against $800k.
const earlyTaxBurden = (proj, { retirementAge, years = SEQUENCE_RISK_YEARS } = {}) => {
  if (!Array.isArray(proj) || proj.length === 0) return null;
  const window = proj.filter(r => r.myAge >= retirementAge && r.myAge < retirementAge + years);
  if (window.length === 0) return null;
  const atRetirement = proj.find(r => r.myAge >= retirementAge);
  const base = atRetirement ? (atRetirement.totalPortfolio || 0) : 0;
  const tax = window.reduce((s, r) => s + (r.totalTax || 0), 0);
  return {
    years: window.length, tax: Math.round(tax),
    portfolioAtRetirement: Math.round(base),
    shareOfPortfolio: base > 0 ? tax / base : null,
    // Conversions are the discretionary part — the tax a strategy CHOSE to pay
    // early, as opposed to the tax it would have owed regardless.
    converted: Math.round(window.reduce((s, r) => s + (r.rothConversion || 0), 0)),
  };
};

// The blend. Legacy on the smooth path is weighted highest, as asked; legacy on
// the bad path carries the rest and is what stops the ranking from rewarding a
// strategy that only works if nothing goes wrong. A plan that cannot fund itself
// under the stress is not merely scored lower — it is disqualified, because no
// amount of legacy compensates for not being able to pay the bills.
const balancedRothScore = ({ base, stressed, baseProj, stressedProj, pi,
                             retirementAge, smoothWeight = 0.6 } = {}) => {
  if (!base || !stressed) return null;
  const w = Math.min(1, Math.max(0, smoothWeight));
  const shortfall = planShortfall(stressedProj, { retirementAge });
  const early = earlyTaxBurden(stressedProj, { retirementAge });
  const blended = w * base.afterTaxLegacy + (1 - w) * stressed.afterTaxLegacy;
  // The cost of the bad path, as a share of what the smooth path promised. This
  // is the strategy's sequence risk, and it is the column worth reading.
  const drawdown = base.afterTaxLegacy > 0
    ? (base.afterTaxLegacy - stressed.afterTaxLegacy) / base.afterTaxLegacy : null;
  return {
    balancedScore: shortfall && shortfall.fails
      // Ordered below every funded strategy, and among failures the one that
      // falls shortest sorts highest — so the list stays meaningful even when
      // nothing survives.
      ? -1e12 + Math.max(-1e11, -shortfall.totalShortfall)
      : blended,
    blendedLegacy: Math.round(blended),
    stressedLegacy: Math.round(stressed.afterTaxLegacy),
    stressedFails: !!(shortfall && shortfall.fails),
    stressedShortfall: shortfall ? Math.round(shortfall.totalShortfall) : 0,
    sequenceDrawdown: drawdown,
    earlyTax: early ? early.tax : null,
    earlyTaxShare: early ? early.shareOfPortfolio : null,
    earlyConverted: early ? early.converted : null,
    smoothWeight: w,
  };
};

// ── ROTH OPTIMIZER SCORING ───────────────────────────────────────────────────
// Reduce a projection to the metrics the Roth Conversion Optimizer ranks by.
// Lives in the engine (not the worker) so the test suite can exercise it.
//
// afterTaxLegacy discounts remaining PRE-TAX dollars by the heirs' assumed
// ordinary tax rate — a $1M traditional IRA is not worth $1M to a beneficiary
// (SECURE Act: non-spouse heirs must drain inherited IRAs within 10 years, at
// their own marginal rates). Roth and brokerage pass at face value (brokerage
// basis steps up at death; embedded-gain nuance is ignored).
// ── TODAY'S DOLLARS ──────────────────────────────────────────────────────────
// The projection is computed in NOMINAL (future) dollars, and it has to be:
// tax brackets, IRMAA tiers, contribution limits and the standard deduction are
// all nominal figures indexed year by year, and a real-dollar engine would have
// to un-index every one of them to apply the law. So the conversion is a
// DISPLAY transform over finished rows, never a change to the computation.
//
// The field list is a whitelist rather than "everything except". A rate or a
// count deflated by mistake is silently wrong — a 7% return shown as 4.2%, a
// guardrail multiplier of 0.9 shown as 0.55 — and nothing downstream would
// catch it. Adding a money field to the engine and forgetting it here shows up
// as a figure that did not move, which is the safe direction to fail in.
const REAL_DOLLAR_FIELDS = [
  'assetDebt', 'assetSaleExcludedGain', 'assetSaleProceeds', 'assetSaleTaxableGain',
  'assetValue', 'brokerageBalance', 'brokerageDividends', 'brokerageWithdrawals',
  'capitalGainsTax', 'charitableGiving', 'contributionsPaused', 'conversionTaxWithdrawal',
  'desiredIncome', 'earlyWithdrawalPenalty', 'earnedIncome', 'engineFederalTax',
  'engineStateTax', 'excessRMD', 'federalDeduction', 'federalOrdinaryTax', 'federalTax',
  'ficaTax', 'healthcareExpense', 'healthcareLTC', 'healthcareMedicare', 'healthcarePre65',
  'hsaNonQualifiedWithdrawals', 'hsaPenalty', 'hsaQualifiedBudget', 'hsaQualifiedWithdrawals',
  'irmaaSurcharge', 'magi', 'netAssetValue', 'netIncome', 'niitTax', 'nonSSIncome',
  'oneTimeExpense', 'oneTimeIncome', 'otherIncome', 'penalizedWithdrawals', 'pension',
  'portfolioWithdrawal', 'preTaxBalance', 'preTaxDeduction', 'preTaxWithdrawals', 'qcd',
  'realizedCapitalGains', 'recurringExpenses', 'rmd', 'rothBalance', 'rothConversion',
  'rothConversionLimit', 'rothWithdrawals', 'socialSecurity', 'ssEarningsTestReduction',
  'stateTax', 'stateTaxableIncome', 'taxableIncome', 'taxableSS', 'totalGuaranteedIncome',
  'totalIncome', 'totalNetWorth', 'totalPortfolio', 'totalTax', 'unfundedShortfall',
  'acaGrossPremium', 'acaNetPremium', 'acaSubsidy', 'solverResidual',
  'rothUnseasonedDrawn', 'rothTaxableEarnings', 'rothUnseasoned',
  'bracketFillRoom', 'bracketFillDraw',
  'annuityIncome', 'annuityExcluded', 'annuityPremium',
  'hsaBalance',
  'guardrailAdjustment', 'strategyDraw',
  'ssShortfallReduction',
];
// Objects whose VALUES are money and whose keys are ids or category names.
const REAL_DOLLAR_MAPS = ['perAccountBalances', 'perAccountContributions', 'recurringExpensesByCategory'];

// Deliberately NOT deflated, and each for a reason worth stating: marketReturn
// and weightedCAGR are rates; guardrailMultiplier is a ratio, and guardrailRate
// and guardrailTargetRate are withdrawal rates; acaFplPercent is a
// percentage of a threshold that indexes on its own schedule; myAge, spouseAge,
// year, yearsFromNow, age65Count and age65OnReturn are counts or dates, not
// money at all. The test pack asserts this list is exhaustive against a real
// projection row, so a money field added to the engine and forgotten here fails
// the build rather than quietly refusing to convert.

// Purchasing power of one dollar in `year`, expressed in the dollars of
// `baseYear`. Uses the plan's own single inflation assumption — the same one the
// engine spends the money at — so a figure divided by this is directly
// comparable to a figure the reader can price today.
const realDeflator = (year, baseYear, inflationRate) =>
  Math.pow(1 + (inflationRate || 0), (year || 0) - (baseYear || 0));

// Map a finished projection into today's dollars. Pure: returns new rows and
// leaves the input untouched, so a caller can hold both bases at once and a
// comparison between them stays honest.
const deflateProjections = (proj, { inflationRate = 0.03, baseYear } = {}) => {
  if (!proj || !proj.length) return proj;
  const base = Number.isFinite(baseYear) ? baseYear : (proj[0].year || 0);
  return proj.map(row => {
    const d = realDeflator(row.year, base, inflationRate);
    if (!(d > 0) || d === 1) return { ...row, displayBasis: 'real', realDeflator: d || 1 };
    const out = { ...row, displayBasis: 'real', realDeflator: d };
    REAL_DOLLAR_FIELDS.forEach(k => {
      if (typeof out[k] === 'number') out[k] = out[k] / d;
    });
    REAL_DOLLAR_MAPS.forEach(k => {
      const m = out[k];
      if (m && typeof m === 'object') {
        const copy = {};
        Object.keys(m).forEach(id => {
          copy[id] = typeof m[id] === 'number' ? m[id] / d : m[id];
        });
        out[k] = copy;
      }
    });
    // One-time events carry their own amounts and are read by the table.
    if (Array.isArray(out.oneTimeEvents)) {
      out.oneTimeEvents = out.oneTimeEvents.map(e => (
        e && typeof e.amount === 'number' ? { ...e, amount: e.amount / d } : e
      ));
    }
    return out;
  });
};

// What the estate is actually WORTH to whoever receives it.
//
// The headline "Legacy at 95" is totalNetWorth, which counts a pre-tax dollar
// and a Roth dollar as the same dollar. They are not: under the SECURE Act a
// non-spouse beneficiary must drain an inherited traditional IRA within ten
// years and pays ordinary rates on every dollar, while Roth and brokerage pass
// at face value (brokerage basis steps up at death; embedded-gain nuance is
// ignored, and stated as such wherever this is displayed).
//
// This is the one place the discount is computed. scoreRothStrategy calls it,
// the dashboard tile calls it, and the retirement-age explorer calls it, so a
// change to the rule cannot land in one of the three and not the others.
const afterTaxLegacyValue = (proj, { legacyAge, heirTaxRate = 0.25 } = {}) => {
  if (!proj || proj.length === 0) return null;
  const at = rowAtOrLast(proj, legacyAge);
  const preTax     = at.preTaxBalance || 0;
  const roth       = at.rothBalance || 0;
  const brokerage  = at.brokerageBalance || 0;
  const hsa        = at.hsaBalance || 0;
  const estate     = at.totalNetWorth || 0;
  // Whatever totalNetWorth counts beyond the four portfolio buckets — the house,
  // other assets, net of any debt. Derived rather than re-summed so this cannot
  // drift from the engine's own net-worth line.
  const nonPortfolio = estate - (preTax + roth + brokerage + hsa);
  // An inherited HSA is ordinary income to a non-spouse beneficiary, all of it,
  // in the year of death — the same treatment as the pre-tax balance, at the
  // same assumed rate. (A spouse can continue it tax-free; this measure is
  // "what reaches whoever inherits", which is the non-spouse case.)
  const taxOnPreTax  = preTax * heirTaxRate;
  const taxOnHSA     = hsa * heirTaxRate;
  return {
    age: at.myAge,
    estate:      Math.round(estate),
    afterTax:    Math.round(estate - taxOnPreTax - taxOnHSA),
    taxOnPreTax: Math.round(taxOnPreTax),
    taxOnHSA:    Math.round(taxOnHSA),
    preTax:      Math.round(preTax),
    roth:        Math.round(roth),
    brokerage:   Math.round(brokerage),
    hsa:         Math.round(hsa),
    nonPortfolio: Math.round(nonPortfolio),
    heirTaxRate,
  };
};

const scoreRothStrategy = (proj, { legacyAge, retirementAge, heirTaxRate = 0.25 } = {}) => {
  if (!proj || proj.length === 0) return null;
  const atLegacy = rowAtOrLast(proj, legacyAge);
  const retYears = proj.filter(p => p.myAge >= (retirementAge ?? 0));
  const sum = (field) => retYears.reduce((s, p) => s + (p[field] || 0), 0);
  // Portfolio-only, which is what the optimizer ranks on: two conversion
  // strategies differ in their accounts, not in the house. Same discount rule as
  // afterTaxLegacyValue, applied to the portfolio slice of it.
  const afterTaxLegacy = (atLegacy.rothBalance || 0) + (atLegacy.brokerageBalance || 0)
    + ((atLegacy.preTaxBalance || 0) + (atLegacy.hsaBalance || 0)) * (1 - heirTaxRate);
  return {
    afterTaxLegacy: Math.round(afterTaxLegacy),
    lifetimeTax: Math.round(sum('totalTax')),
    lifetimeIRMAA: Math.round(sum('irmaaSurcharge')),
    lifetimeACASubsidy: Math.round(sum('acaSubsidy')),
    lifetimeConversions: Math.round(sum('rothConversion')),
    endPreTax: atLegacy.preTaxBalance || 0,
    endRoth: atLegacy.rothBalance || 0,
    endTotal: atLegacy.totalPortfolio || 0,
  };
};

// ── SPENDING PHASES (go-go / slow-go / no-go) ────────────────────────────────
// Real retirement spending is not flat: T. Rowe Price and JPMorgan spending
// research show a "retirement smile" — spending runs 20-30% higher in the
// active early years (go-go), declines through the slow-go years, and settles
// lower in the no-go years (healthcare is modeled separately and rises, which
// is why this multiplier applies to BASE discretionary spending only).
// Band semantics: myAge <= goGoEndAge → goGo; <= slowGoEndAge → slowGo; else noGo.
// Returns 1 (no adjustment) when the feature is disabled or fields are absent,
// so plans saved before this feature behave identically.
const getSpendingPhaseMultiplier = (pi, myAge) => {
  if (!pi || !pi.spendingPhasesEnabled) return 1;
  const goGoEnd = pi.goGoEndAge ?? 75;
  const slowGoEnd = pi.slowGoEndAge ?? 85;
  if (myAge <= goGoEnd) return pi.goGoMultiplier ?? 1.0;
  if (myAge <= slowGoEnd) return pi.slowGoMultiplier ?? 0.85;
  return pi.noGoMultiplier ?? 0.75;
};

// Applicable percentage (required contribution as a fraction of MAGI) for a
// given % of FPL, per the 2026 post-ARPA table. Returns null when the household
// is outside the 100%–400% eligibility window.
const getACAApplicablePercentage = (fplPercent, taxIndexYears = 0) => {
  if (fplPercent < 100 || fplPercent > 400) return null;
  const pct = publishedFor('acaPercentages', taxIndexYears).table;
  const row = pct.find(r => fplPercent <= r.hi) || pct[pct.length - 1];
  const span = row.hi - row.lo;
  const t = span > 0 ? Math.min(Math.max((fplPercent - row.lo) / span, 0), 1) : 0;
  return row.pctLo + (row.pctHi - row.pctLo) * t;
};

// Premium tax credit for a household. The credit = benchmark (SLCSP) premium
// minus the required contribution (applicablePct × MAGI), floored at 0.
// FPL is indexed forward by general inflation for future projection years.
// ACA MAGI = AGI + tax-exempt interest + UNTAXED Social Security (the caller is
// responsible for building that base — see computeProjections).
const calculateACAPremiumCredit = ({ magi, householdSize, benchmarkPremium, yearsFromNow = 0, inflationRate = 0.03 }) => {
  const fp = publishedFor('fpl', yearsFromNow, inflationRate);
  const fpl = (fp.table[Math.min(Math.max(householdSize, 1), 8)] || fp.table[1]) * fp.factor;
  const fplPercent = fpl > 0 ? (magi / fpl) * 100 : Infinity;
  const applicablePct = getACAApplicablePercentage(fplPercent, yearsFromNow);
  if (applicablePct === null) {
    // Below 100% FPL (Medicaid territory in expansion states) or above the 400%
    // hard cliff (back since 1/1/2026): no marketplace credit — full premium.
    return { subsidy: 0, netPremium: benchmarkPremium, fplPercent, applicablePct: null, cliff: fplPercent > 400 };
  }
  const requiredContribution = magi * applicablePct;
  const subsidy = Math.max(0, benchmarkPremium - requiredContribution);
  return { subsidy, netPremium: benchmarkPremium - subsidy, fplPercent, applicablePct, cliff: false };
};

// Calculate ACA subsidy eligibility (simplified summary — 2026 post-ARPA rules).
// The ARPA-era "no cliff, 8.5% cap above 400%" law expired 12/31/2025; above
// 400% FPL there is NO premium tax credit at all.
const calculateACASubsidy = (income, householdSize, filingStatus) => {
  const fpl = ACA_FPL_2025[Math.min(householdSize, 8)] || ACA_FPL_2025[2];
  const fplPercent = (income / fpl) * 100;

  if (fplPercent < 100) {
    return { eligible: false, fplPercent, reason: 'Below 100% FPL - may qualify for Medicaid' };
  }
  if (fplPercent > 400) {
    return { eligible: false, fplPercent, premiumCap: null, reason: 'Above 400% FPL - subsidy cliff (no premium tax credit as of 2026)' };
  }
  const applicablePct = getACAApplicablePercentage(fplPercent);
  return { eligible: true, fplPercent, premiumCap: applicablePct * 100, tier: fplPercent <= 150 ? 'Silver 94' : fplPercent <= 200 ? 'Silver 87' : fplPercent <= 250 ? 'Silver 73' : 'Silver' };
};


// Two settings mean "the engine charges no pre-65 healthcare", and they differ
// only in what the user is asserting:
//   'none'        — not accounted for anywhere. A pre-65 retirement is understated,
//                   and getDataWarnings says so.
//   'in_spending' — already inside Desired Retirement Income. Common and correct:
//                   retiree coverage through a spouse's employer or pension system,
//                   or a premium the user simply budgeted themselves. Nothing is
//                   missing, so warning about it is noise.
// Both take the same $0 pre-65 path below; keeping them behind one predicate stops
// the next variant from being missed at one of the call sites that gate the UI.
const HEALTHCARE_MODELS_UNPRICED = ['none', 'in_spending'];
const healthcareCostsModeled = (pi) =>
  !HEALTHCARE_MODELS_UNPRICED.includes((pi && pi.healthcareModel) || 'none');

// ── LONG-TERM CARE ───────────────────────────────────────────────────────────
// Who is on the household's healthcare bill this year.
const healthcarePeople = (pi, myAge, spouseAge, primaryAlive, spouseAlive) => {
  const people = [];
  if (primaryAlive) people.push({ age: myAge, label: 'me', lifeExp: pi.myLifeExpectancy || 85, retirementAge: pi.myRetirementAge ?? 65 });
  if (spouseAlive && pi.filingStatus === 'married_joint') people.push({ age: spouseAge, label: 'spouse', lifeExp: pi.spouseLifeExpectancy || 87, retirementAge: pi.spouseRetirementAge ?? 65 });
  return people;
};

// Genworth Cost of Care 2024 medians, monthly, today's dollars.
const LTC_MONTHLY_ASSISTED_LIVING_2025 = 5900; // assisted living
const LTC_DEFAULT_DURATION_MONTHS = 28;      // the deterministic default: 28 months before death
const LTC_MONTHLY_HOME_CARE_2025 = 6300;      // home health aide, 44 hrs/week
const LTC_MONTHLY_NURSING_HOME_2025 = 10600;  // nursing home, private room
const LTC_STRESS_MONTHS = 60;                 // the stress case: five years

// What the population data say about paid care after 65 (HHS/ASPE, Urban
// Institute): about 70% will need some, the typical episode is around two
// years, and one in five who need care need it for more than five years. A
// lognormal with median 2 years and σ ≈ 1.09 puts 20% of episodes past five
// years; capped at ten. Care setting is drawn separately, weighted toward
// home care, which is where most paid care happens. The expected value of
// this model is close to the 28-month default the deterministic window uses
// — the default is the average; the simulation shows the spread around it.
const LTC_EPISODE_MODEL = Object.freeze({
  pNeed: 0.70,
  medianYears: 2.0,
  sigma: 1.09,
  maxYears: 10,
  settings: Object.freeze([
    { key: 'home',     p: 0.45, monthly: LTC_MONTHLY_HOME_CARE_2025 },
    { key: 'assisted', p: 0.30, monthly: LTC_MONTHLY_ASSISTED_LIVING_2025 },
    { key: 'nursing',  p: 0.25, monthly: LTC_MONTHLY_NURSING_HOME_2025 },
  ]),
});

// One person's episode: { months, monthly, setting }. `rand` is a uniform
// [0,1) source so a test can script it. Draw order is fixed: need, then two
// uniforms for the duration, then the setting.
const sampleLTCEpisode = (rand = Math.random, model = LTC_EPISODE_MODEL) => {
  if (rand() >= model.pNeed) return { months: 0, monthly: 0, setting: null };
  let u1 = rand(), u2 = rand();
  if (u1 <= 0) u1 = 1e-12;
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const years = Math.min(model.maxYears, model.medianYears * Math.exp(model.sigma * z));
  const months = Math.max(1, Math.round(years * 12));
  const u = rand();
  let acc = 0, setting = model.settings[model.settings.length - 1];
  for (const st of model.settings) { acc += st.p; if (u < acc) { setting = st; break; } }
  return { months, monthly: setting.monthly, setting: setting.key };
};

// The care each person is planned for: { me: {months, monthly}, spouse: {…} }
// or null when long-term care is off.
//   'none'    — off
//   'default' — 28 months of assisted living for each person
//   'custom'  — the entered months and monthly cost for each person
//   'stress'  — five years of nursing-home care for the SURVIVOR (the later
//               life expectancy; the primary when single) and none for the
//               other. The worst realistic case: no spouse left to give
//               informal care, and the estate at its lowest.
//   pi.ltcPerPerson — an explicit per-person plan, which wins over the model;
//               this is how the Monte Carlo feeds each simulation's draw in.
// A plan saved before ltcModel existed is read the way it always was: care
// under the comprehensive healthcare model, none otherwise.
const ltcPlanFor = (pi) => {
  if (!pi) return null;
  const model = pi.ltcModel !== undefined && pi.ltcModel !== null
    ? pi.ltcModel
    : (pi.healthcareModel === 'comprehensive' ? 'default' : 'none');
  if (model === 'none') return null;
  const per = (p) => ({ months: Math.max(0, Number(p && p.months) || 0), monthly: Math.max(0, Number(p && p.monthly) || 0) });
  if (pi.ltcPerPerson && typeof pi.ltcPerPerson === 'object') {
    return { me: per(pi.ltcPerPerson.me), spouse: per(pi.ltcPerPerson.spouse) };
  }
  if (model === 'stress') {
    const married = pi.filingStatus === 'married_joint';
    const spouseSurvives = married && survivorOf({ ...pi,
      myLifeExpectancy: pi.myLifeExpectancy || 85, spouseLifeExpectancy: pi.spouseLifeExpectancy || 87 }) === 'spouse';
    const hit = { months: LTC_STRESS_MONTHS, monthly: LTC_MONTHLY_NURSING_HOME_2025 };
    const none = { months: 0, monthly: 0 };
    return spouseSurvives ? { me: none, spouse: hit } : { me: hit, spouse: none };
  }
  const both = { months: pi.ltcDurationMonths || LTC_DEFAULT_DURATION_MONTHS, monthly: pi.ltcMonthlyAmount || LTC_MONTHLY_ASSISTED_LIVING_2025 };
  return { me: both, spouse: both };
};

// This year's LTC bill for the people listed, in nominal dollars. The window
// is the final `months` of each person's life expectancy, never starting
// before 65; the year [age, age+1) is billed only for the months that fall
// inside it, so the lifetime total is exactly `months` of care.
const ltcCostFor = (pi, people, medInflationFactor) => {
  const plan = ltcPlanFor(pi);
  if (!plan) return 0;
  let cost = 0;
  people.forEach(person => {
    const p = plan[person.label];
    if (!p || !(p.months > 0) || !(p.monthly > 0)) return;
    const windowStart = Math.max(65, person.lifeExp - p.months / 12);
    const overlapStart = Math.max(person.age, windowStart);
    const overlapEnd = Math.min(person.age + 1, person.lifeExp);
    const monthsThisYear = Math.max(0, (overlapEnd - overlapStart) * 12);
    if (monthsThisYear > 0) cost += p.monthly * monthsThisYear * medInflationFactor;
  });
  return cost;
};

// ── HEALTHCARE EXPENSE CALCULATOR ───────────────────────────────────────────────
// Unified function that computes annual healthcare costs for a given year.
// Called by the projection engine for each year — results flow into the year data.
const calculateHealthcareExpenses = (pi, myAge, spouseAge, yearsFromNow, primaryAlive, spouseAlive) => {
  if (!healthcareCostsModeled(pi)) {
    // Even with healthcare modeling off, standard Medicare Part B + Part D
    // premiums are charged for each person 65+. The engine always charges
    // IRMAA surcharges (they're income-driven, like a tax), and a surcharge
    // without the base premium it surcharges is inconsistent. Pre-65 costs,
    // Medigap, OOP, and LTC remain opted out under 'none'.
    const medInflation = pi.medicalInflation || MEDICAL_INFLATION_RATE;
    const medInflationFactor = Math.pow(1 + medInflation, yearsFromNow);
    const basePremiumAnnual = (MEDICARE_PART_B_PREMIUM_2025 + MEDICARE_PART_D_PREMIUM_2025) * 12 * medInflationFactor;
    let medicareCost = 0;
    if (primaryAlive && myAge >= 65) medicareCost += basePremiumAnnual;
    if (pi.filingStatus === 'married_joint' && spouseAlive && spouseAge >= 65) medicareCost += basePremiumAnnual;
    medicareCost = Math.round(medicareCost);
    // Long-term care is its OWN switch (ltcModel), not part of the healthcare
    // model — the Personal Info control says so, and until this path billed it
    // a household with healthcare "in my spending" and LTC set to Default was
    // quietly projected with no care costs at all.
    const ltcCost = Math.round(ltcCostFor(pi, healthcarePeople(pi, myAge, spouseAge, primaryAlive, spouseAlive), medInflationFactor));
    return { total: medicareCost + ltcCost, pre65: 0, medicare: medicareCost, ltc: ltcCost, breakdown: null };
  }
  
  const medInflation = pi.medicalInflation || MEDICAL_INFLATION_RATE;
  const medInflationFactor = Math.pow(1 + medInflation, yearsFromNow);
  
  let pre65Cost = 0;
  let medicareCost = 0;
  let ltcCost = 0;
  let acaPersons = 0; // under-65 retired persons whose premium is MAGI-based (pre65Coverage: 'aca')
  const isMarried = pi.filingStatus === 'married_joint';

  // Determine who needs healthcare costs modeled
  const people = healthcarePeople(pi, myAge, spouseAge, primaryAlive, spouseAlive);

  people.forEach(person => {
    if (person.age < 65) {
      // PRE-MEDICARE. Two coverage models:
      //  - 'flat' (default): fixed annual cost (employer or self-estimated ACA).
      //  - 'aca': once the person is RETIRED, the premium is MAGI-driven
      //    (benchmark − premium tax credit) and cannot be computed here — the
      //    projection loop prices it after MAGI is known. We only COUNT those
      //    people. Pre-retirement years still use the flat cost (employer coverage).
      if (pi.pre65Coverage === 'aca' && person.age >= person.retirementAge) {
        acaPersons++;
      } else {
        const annualPre65 = (pi.pre65HealthcareAnnual || PRE_65_HEALTHCARE_ANNUAL_2025);
        pre65Cost += annualPre65 * medInflationFactor;
      }
    } else {
      // MEDICARE (age 65+): Part B + Part D + optional Medigap + OOP
      // Note: IRMAA surcharges are handled separately in the engine
      let annualMedicare = MEDICARE_PART_B_PREMIUM_2025 * 12;
      annualMedicare += MEDICARE_PART_D_PREMIUM_2025 * 12;
      
      if (pi.healthcareModel === 'moderate' || pi.healthcareModel === 'comprehensive' || 
          (pi.healthcareModel === 'custom' && pi.includeMedigap)) {
        annualMedicare += MEDICARE_SUPPLEMENT_PREMIUM_2025 * 12;
      }
      
      annualMedicare += (pi.post65OOPAnnual || MEDICARE_OOP_ANNUAL_2025);
      medicareCost += annualMedicare * medInflationFactor;
    }
    
  });
  // LONG-TERM CARE: each person's window of care in the final months of life
  // (see ltcPlanFor for how the window is sized).
  ltcCost += ltcCostFor(pi, people, medInflationFactor);
  
  const total = Math.round(pre65Cost + medicareCost + ltcCost);
  return { total, pre65: Math.round(pre65Cost), medicare: Math.round(medicareCost), ltc: Math.round(ltcCost),
    acaPersons, // priced by the projection loop (MAGI-dependent), NOT included in `total`
    breakdown: { numPeople: people.length, pre65Count: people.filter(p => p.age < 65).length, medicareCount: people.filter(p => p.age >= 65).length }
  };
};

// ── RECURRING EXPENSE CALCULATOR ────────────────────────────────────────────────
// Computes total recurring expenses for a given year based on the expense list.
// survivorSpendFactor: under survivor modeling, recurring expenses are household-
// level line items (the UI exposes no per-person owner), so when exactly one
// spouse is alive they get the same spending haircut as the base retirement
// income (pi.survivorSpendingFactor, default 0.75). Previously they continued at
// 100% after a death, inconsistent with the base-spending step-down.
const calculateRecurringExpenses = (expenses, myAge, spouseAge, yearsFromNow, generalInflation, survivorSpendFactor = 1) => {
  if (!expenses || expenses.length === 0) return { total: 0, byCategory: {} };

  let total = 0;
  const byCategory = {};

  expenses.forEach(exp => {
    const ownerAge = exp.owner === 'spouse' ? spouseAge : myAge;
    // Same trap as the contribution window: `ownerAge >= undefined` is false, so
    // an expense with no age bounds is skipped in every year and the plan looks
    // cheaper than it is. An unbounded expense means "always" — bound it that
    // way rather than dropping it. A row that really should not apply says so
    // with a window that excludes the year.
    const from = Number.isFinite(exp.startAge) ? exp.startAge : -Infinity;
    const to = Number.isFinite(exp.endAge) ? exp.endAge : Infinity;
    if (ownerAge >= from && ownerAge <= to) {
      const expInflation = exp.inflationRate !== undefined ? exp.inflationRate : generalInflation;
      const inflationFactor = Math.pow(1 + expInflation, yearsFromNow);
      const adjustedAmount = exp.amount * inflationFactor * survivorSpendFactor;
      total += adjustedAmount;
      const cat = exp.category || 'other';
      byCategory[cat] = (byCategory[cat] || 0) + adjustedAmount;
    }
  });

  return { total: Math.round(total), byCategory };
};

// Alias of MEDICARE_PART_B_STANDARD_2025 (declared above with the IRMAA table).
// Kept as a separate export name for the healthcare components, but pointed at
// the same value so a CMS update only has to be made in one place.
const MEDICARE_PART_B_PREMIUM_2025 = MEDICARE_PART_B_STANDARD_2025;
const MEDICARE_PART_D_PREMIUM_2025 = 39;     // Avg monthly Part D base premium (2026; national base ~$38.99)
const MEDICARE_SUPPLEMENT_PREMIUM_2025 = 175; // Avg monthly Medigap premium (2025)
const MEDICARE_OOP_ANNUAL_2025 = 2000;       // Avg annual out-of-pocket (copays, dental, vision)
const PRE_65_HEALTHCARE_ANNUAL_2025 = 12000; // Avg annual ACA/employer premium for one person
const ACA_BENCHMARK_PREMIUM_2026 = 14000;    // Default unsubsidized silver benchmark (SLCSP) per person/yr — typical for an early retiree in their late 50s/60s; users should replace with their healthcare.gov quote
const MEDICAL_INFLATION_RATE = 0.05;         // Healthcare cost inflation (higher than general CPI)

const HISTORICAL_RETURNS = [
  { year: 1928, stock:  0.4361, bond:  0.0084, cpi: -0.0117 },
  { year: 1929, stock: -0.0830, bond:  0.0420, cpi:  0.0058 },
  { year: 1930, stock: -0.2512, bond:  0.0454, cpi: -0.0640 },
  { year: 1931, stock: -0.4384, bond: -0.0256, cpi: -0.0932 },
  { year: 1932, stock: -0.0864, bond:  0.0879, cpi: -0.1027 },
  { year: 1933, stock:  0.4998, bond:  0.0186, cpi:  0.0076 },
  { year: 1934, stock: -0.0119, bond:  0.0796, cpi:  0.0152 },
  { year: 1935, stock:  0.4674, bond:  0.0447, cpi:  0.0299 },
  { year: 1936, stock:  0.3194, bond:  0.0502, cpi:  0.0145 },
  { year: 1937, stock: -0.3534, bond:  0.0138, cpi:  0.0286 },
  { year: 1938, stock:  0.2928, bond:  0.0421, cpi: -0.0278 },
  { year: 1939, stock: -0.0110, bond:  0.0441, cpi: -0.0048 },
  { year: 1940, stock: -0.1067, bond:  0.0540, cpi:  0.0096 },
  { year: 1941, stock: -0.1277, bond: -0.0202, cpi:  0.0972 },
  { year: 1942, stock:  0.1917, bond:  0.0229, cpi:  0.0929 },
  { year: 1943, stock:  0.2506, bond:  0.0249, cpi:  0.0316 },
  { year: 1944, stock:  0.1903, bond:  0.0258, cpi:  0.0211 },
  { year: 1945, stock:  0.3582, bond:  0.0380, cpi:  0.0225 },
  { year: 1946, stock: -0.0843, bond:  0.0313, cpi:  0.1817 },
  { year: 1947, stock:  0.0520, bond:  0.0092, cpi:  0.0901 },
  { year: 1948, stock:  0.0570, bond:  0.0195, cpi:  0.0271 },
  { year: 1949, stock:  0.1830, bond:  0.0466, cpi: -0.0180 },
  { year: 1950, stock:  0.3081, bond:  0.0043, cpi:  0.0579 },
  { year: 1951, stock:  0.2368, bond: -0.0030, cpi:  0.0587 },
  { year: 1952, stock:  0.1815, bond:  0.0227, cpi:  0.0088 },
  { year: 1953, stock: -0.0121, bond:  0.0414, cpi:  0.0062 },
  { year: 1954, stock:  0.5256, bond:  0.0329, cpi: -0.0050 },
  { year: 1955, stock:  0.3260, bond: -0.0134, cpi:  0.0037 },
  { year: 1956, stock:  0.0744, bond: -0.0226, cpi:  0.0286 },
  { year: 1957, stock: -0.1046, bond:  0.0680, cpi:  0.0302 },
  { year: 1958, stock:  0.4372, bond: -0.0210, cpi:  0.0176 },
  { year: 1959, stock:  0.1206, bond: -0.0265, cpi:  0.0150 },
  { year: 1960, stock:  0.0034, bond:  0.1164, cpi:  0.0148 },
  { year: 1961, stock:  0.2664, bond:  0.0206, cpi:  0.0067 },
  { year: 1962, stock: -0.0881, bond:  0.0569, cpi:  0.0122 },
  { year: 1963, stock:  0.2261, bond:  0.0168, cpi:  0.0165 },
  { year: 1964, stock:  0.1642, bond:  0.0373, cpi:  0.0119 },
  { year: 1965, stock:  0.1240, bond:  0.0072, cpi:  0.0192 },
  { year: 1966, stock: -0.0997, bond:  0.0291, cpi:  0.0335 },
  { year: 1967, stock:  0.2380, bond: -0.0158, cpi:  0.0304 },
  { year: 1968, stock:  0.1081, bond:  0.0327, cpi:  0.0472 },
  { year: 1969, stock: -0.0824, bond: -0.0501, cpi:  0.0611 },
  { year: 1970, stock:  0.0356, bond:  0.1675, cpi:  0.0549 },
  { year: 1971, stock:  0.1422, bond:  0.0979, cpi:  0.0336 },
  { year: 1972, stock:  0.1876, bond:  0.0282, cpi:  0.0341 },
  { year: 1973, stock: -0.1431, bond:  0.0366, cpi:  0.0880 },
  { year: 1974, stock: -0.2590, bond:  0.0199, cpi:  0.1220 },
  { year: 1975, stock:  0.3700, bond:  0.0361, cpi:  0.0701 },
  { year: 1976, stock:  0.2384, bond:  0.1598, cpi:  0.0481 },
  { year: 1977, stock: -0.0718, bond:  0.0129, cpi:  0.0677 },
  { year: 1978, stock:  0.0656, bond: -0.0078, cpi:  0.0903 },
  { year: 1979, stock:  0.1844, bond:  0.0067, cpi:  0.1331 },
  { year: 1980, stock:  0.3242, bond: -0.0299, cpi:  0.1240 },
  { year: 1981, stock: -0.0491, bond:  0.0820, cpi:  0.0894 },
  { year: 1982, stock:  0.2141, bond:  0.3281, cpi:  0.0387 },
  { year: 1983, stock:  0.2251, bond:  0.0320, cpi:  0.0380 },
  { year: 1984, stock:  0.0627, bond:  0.1373, cpi:  0.0395 },
  { year: 1985, stock:  0.3216, bond:  0.2571, cpi:  0.0377 },
  { year: 1986, stock:  0.1847, bond:  0.2428, cpi:  0.0113 },
  { year: 1987, stock:  0.0523, bond: -0.0496, cpi:  0.0441 },
  { year: 1988, stock:  0.1681, bond:  0.0822, cpi:  0.0442 },
  { year: 1989, stock:  0.3149, bond:  0.1769, cpi:  0.0465 },
  { year: 1990, stock: -0.0317, bond:  0.0624, cpi:  0.0611 },
  { year: 1991, stock:  0.3055, bond:  0.1500, cpi:  0.0306 },
  { year: 1992, stock:  0.0767, bond:  0.0936, cpi:  0.0290 },
  { year: 1993, stock:  0.0999, bond:  0.1421, cpi:  0.0275 },
  { year: 1994, stock:  0.0131, bond: -0.0804, cpi:  0.0267 },
  { year: 1995, stock:  0.3711, bond:  0.2348, cpi:  0.0254 },
  { year: 1996, stock:  0.2268, bond:  0.0143, cpi:  0.0332 },
  { year: 1997, stock:  0.3310, bond:  0.0994, cpi:  0.0170 },
  { year: 1998, stock:  0.2834, bond:  0.1492, cpi:  0.0161 },
  { year: 1999, stock:  0.2089, bond: -0.0825, cpi:  0.0268 },
  { year: 2000, stock: -0.0903, bond:  0.1666, cpi:  0.0339 },
  { year: 2001, stock: -0.1185, bond:  0.0557, cpi:  0.0155 },
  { year: 2002, stock: -0.2197, bond:  0.1525, cpi:  0.0238 },
  { year: 2003, stock:  0.2864, bond:  0.0038, cpi:  0.0188 },
  { year: 2004, stock:  0.1077, bond:  0.0449, cpi:  0.0326 },
  { year: 2005, stock:  0.0483, bond:  0.0287, cpi:  0.0342 },
  { year: 2006, stock:  0.1561, bond:  0.0196, cpi:  0.0254 },
  { year: 2007, stock:  0.0548, bond:  0.1021, cpi:  0.0408 },
  { year: 2008, stock: -0.3655, bond:  0.2010, cpi:  0.0009 },
  { year: 2009, stock:  0.2594, bond: -0.1112, cpi:  0.0272 },
  { year: 2010, stock:  0.1482, bond:  0.0846, cpi:  0.0150 },
  { year: 2011, stock:  0.0210, bond:  0.1604, cpi:  0.0296 },
  { year: 2012, stock:  0.1589, bond:  0.0297, cpi:  0.0174 },
  { year: 2013, stock:  0.3215, bond: -0.0911, cpi:  0.0150 },
  { year: 2014, stock:  0.1352, bond:  0.1075, cpi:  0.0076 },
  { year: 2015, stock:  0.0136, bond:  0.0128, cpi:  0.0073 },
  { year: 2016, stock:  0.1196, bond:  0.0069, cpi:  0.0207 },
  { year: 2017, stock:  0.2183, bond:  0.0228, cpi:  0.0211 },
  { year: 2018, stock: -0.0438, bond: -0.0002, cpi:  0.0191 },
  { year: 2019, stock:  0.3149, bond:  0.0986, cpi:  0.0229 },
  { year: 2020, stock:  0.1840, bond:  0.1133, cpi:  0.0136 },
  { year: 2021, stock:  0.2871, bond: -0.0442, cpi:  0.0703 },
  { year: 2022, stock: -0.1811, bond: -0.1786, cpi:  0.0645 },
  { year: 2023, stock:  0.2629, bond:  0.0561, cpi:  0.0334 },
  { year: 2024, stock:  0.2502, bond:  0.0098, cpi:  0.0290 },
];

// ── PER-ACCOUNT RETURN MODEL ─────────────────────────────────────────────────
// The Monte Carlo used to shock every account with ONE random return drawn
// around ONE mean, so a 4% bond-heavy brokerage and an 8% all-stock 401(k)
// were both simulated as the same 7% / 15% fund. The plan's own account CAGRs
// were ignored in every simulated year, and the median disagreed with the
// straight-line projection for a reason that had nothing to do with risk.
//
// This model keeps each account centred on its own CAGR and gives it the
// volatility that CAGR implies. The only extra assumption is the two-asset
// line the CAGRs are read against: a stock fund and a bond fund with a
// long-run CAGR and volatility each. An account's CAGR places it on that line
// (7% → all stock, 3.5% → all bond, 5.25% → half and half; outside the line it
// is clamped), and its volatility is the blend's, with the assets' historical
// near-zero correlation. One market shock per simulated year moves every
// account together, scaled by its own volatility — accounts are not
// diversified against each other, which is the conservative reading.
//
// The arithmetic mean each account is drawn around is its CAGR plus σ²/2, so
// the simulation compounds at the plan's own rate (see the Monte Carlo tab's
// note on arithmetic vs geometric means).
const RETURN_MODEL_DEFAULTS = Object.freeze({
  stockCagr: 0.07, stockVol: 0.15, bondCagr: 0.035, bondVol: 0.05, correlation: 0,
});
const impliedStockWeight = (cagr, a = RETURN_MODEL_DEFAULTS) => {
  const span = a.stockCagr - a.bondCagr;
  if (!(span > 0)) return 1;
  const w = ((Number(cagr) || 0) - a.bondCagr) / span;
  return Math.max(0, Math.min(1, w));
};
const blendVolatility = (w, a = RETURN_MODEL_DEFAULTS) =>
  Math.sqrt(Math.max(0,
    w * w * a.stockVol * a.stockVol
    + (1 - w) * (1 - w) * a.bondVol * a.bondVol
    + 2 * w * (1 - w) * (a.correlation || 0) * a.stockVol * a.bondVol));
// → { byId: { [id]: { cagr, weight, sigma, mean } }, portfolio: { weight, sigma, cagr, mean } }
// portfolio figures are balance-weighted, for the single blended number a
// guardrail or a chart needs.
const accountReturnModel = (accts, overrides = {}) => {
  const a = { ...RETURN_MODEL_DEFAULTS, ...overrides };
  // One volatility input scales the whole line: a stock volatility of 10%
  // (two-thirds of the default) brings the bond fund to two-thirds of its
  // default too, and zero switches every account's volatility off — which is
  // what a user typing 0 means, and what the zero-volatility tests rely on.
  if (overrides.stockVol !== undefined && overrides.bondVol === undefined && RETURN_MODEL_DEFAULTS.stockVol > 0) {
    a.bondVol = RETURN_MODEL_DEFAULTS.bondVol * (Number(overrides.stockVol) || 0) / RETURN_MODEL_DEFAULTS.stockVol;
  }
  const byId = {};
  let bal = 0, wSum = 0, cSum = 0;
  (accts || []).forEach(acct => {
    const cagr = Number(acct.cagr) || 0;
    const weight = impliedStockWeight(cagr, a);
    const sigma = blendVolatility(weight, a);
    byId[acct.id] = { cagr, weight, sigma, mean: cagr + sigma * sigma / 2 };
    const b = Math.max(0, Number(acct.balance) || 0);
    bal += b; wSum += b * weight; cSum += b * cagr;
  });
  const pw = bal > 0 ? wSum / bal : 1;
  const pc = bal > 0 ? cSum / bal : a.stockCagr;
  const ps = blendVolatility(pw, a);
  return { byId, portfolio: { weight: pw, sigma: ps, cagr: pc, mean: pc + ps * ps / 2 }, assumptions: a };
};

// Build a sequence of N years of returns starting at the given calendar year.
// For an N-year retirement starting in startYear, returns the N consecutive
// historical returns. If we'd run past the end of the dataset, we wrap by
// continuing from the first available year (this only matters for very long
// horizons starting in recent years; for typical 30-year retirements
// starting before 1995, the wrap never happens).
const getHistoricalSequence = (startYear, numYears, assetMix = 0.7) => {
  // B10: previously, an unknown startYear silently fell back to the 1928 sequence —
  // users got Great-Depression returns thinking they'd run their selected year. Reject
  // out-of-range years explicitly so callers see the problem.
  const startIdx = HISTORICAL_RETURNS.findIndex(r => r.year === startYear);
  if (startIdx < 0) {
    const first = HISTORICAL_RETURNS[0].year;
    const last = HISTORICAL_RETURNS[HISTORICAL_RETURNS.length - 1].year;
    throw new Error(`getHistoricalSequence: startYear ${startYear} is outside the historical range (${first}–${last}).`);
  }
  const sequence = [];
  for (let i = 0; i < numYears; i++) {
    const idx = (startIdx + i) % HISTORICAL_RETURNS.length;
    const data = HISTORICAL_RETURNS[idx];
    // Blend stock/bond per the asset mix (e.g., 70/30 default)
    const blendedReturn = data.stock * assetMix + data.bond * (1 - assetMix);
    sequence.push({
      year: data.year,
      yearOffset: i,
      stockReturn: data.stock,
      bondReturn: data.bond,
      blendedReturn,
      cpi: data.cpi,
    });
  }
  return sequence;
};

// Get the list of valid starting years for a given horizon.
// For a 30-year retirement, the latest start year that has 30 years of data
// is 1995 (1995..2024). We can still allow later starts and wrap, but by
// default we restrict to "complete" historical sequences.
const getValidStartYears = (numYears, allowWrap = false) => {
  if (allowWrap) {
    return HISTORICAL_RETURNS.map(r => r.year);
  }
  const lastYear = HISTORICAL_RETURNS[HISTORICAL_RETURNS.length - 1].year;
  return HISTORICAL_RETURNS
    .filter(r => r.year + numYears - 1 <= lastYear)
    .map(r => r.year);
};

// Walk the ordinary federal brackets over an ALREADY-DEDUCTED taxable income.
//
// Split out of calculateFederalTax, which takes gross and applies the deduction
// itself. Both shapes are needed: a projection year knows its gross and wants a
// number, while a Form 1040 arrives at taxable income on line 15 and computes
// the tax on line 16 — the deduction was already spent on line 12, and feeding
// gross to a function that deducts again would double-count it.
//
// This mirrors applyStateBrackets, which the state engine already separates the
// same way for the same reason.
const federalTaxOnTaxableIncome = (taxableIncome, filingStatus, yearsFromNow = 0, inflationRate = 0.03) => {
  const yearBrackets = bracketsFor(filingStatus, yearsFromNow, inflationRate);
  let tax = 0;
  let remainingIncome = Math.max(0, taxableIncome);
  for (const bracket of yearBrackets) {
    if (remainingIncome <= 0) break;
    const width = bracket.max === Infinity ? Infinity : bracket.max - bracket.min;
    const taxableInBracket = Math.min(remainingIncome, width);
    tax += taxableInBracket * bracket.rate;
    remainingIncome -= taxableInBracket;
  }
  return tax;
};

// opts (all optional): { age65Count, taxYear, magi } — see getFederalDeduction.
// Omitting them yields the plain standard deduction, i.e. the historic behavior.
// `magi` defaults to grossIncome; pass it explicitly at call sites where the two
// differ (e.g. the final tax block, whose base excludes capital gains).
const calculateFederalTax = (grossIncome, filingStatus, yearsFromNow = 0, inflationRate = 0.03, opts = {}) => {
  const adjustedDeduction = getFederalDeduction(filingStatus, yearsFromNow, inflationRate, {
    ...opts,
    magi: opts.magi !== undefined && opts.magi !== null ? opts.magi : grossIncome,
  });
  const taxableIncome = Math.max(0, grossIncome - adjustedDeduction);
  return federalTaxOnTaxableIncome(taxableIncome, filingStatus, yearsFromNow, inflationRate);
};

const calculateStateTax = (grossIncome, state, filingStatus, yearsFromNow = 0, inflationRate = 0.03, taxableSS = 0, retirementIncome = 0, extraParams = {}) => {
  // ── PROGRESSIVE STATES: config-driven engine (brackets, per-state deductions,
  //    exemptions/credits, federal deductibility, retirement exclusions) ──
  if (STATE_TAX_CONFIG[state]) {
    return calculateStateTaxProgressive(
      grossIncome, state, filingStatus, yearsFromNow, inflationRate,
      taxableSS, retirementIncome, extraParams
    );
  }

  // ── FLAT-TAX STATES: Simplified flat-rate approximation ──
  // The rate on income less the federal standard deduction for the year.
  const sd = publishedFor('stdDeduction', yearsFromNow, inflationRate);
  const adjustedDeduction = (sd.table[filingStatus] || sd.table.married_joint) * sd.factor;
  // Exclude taxable SS from state income for states that don't tax it (41 of 50 states)
  const ssExclusion = STATES_THAT_TAX_SS.has(state) ? 0 : taxableSS;
  // Pension exclusion (most states with retirement-income exemption only exempt pensions).
  const pensionExclusion = STATES_EXEMPT_RETIREMENT_INCOME.has(state) ? retirementIncome : 0;
  // Broad qualified-distribution exclusion (IL/MS/PA exempt 401k/IRA withdrawals too — B9).
  const qualifiedWithdrawals = extraParams.qualifiedRetirementWithdrawals || 0;
  const qualifiedExclusion = STATES_EXEMPT_ALL_RETIREMENT_DISTRIBUTIONS.has(state) ? qualifiedWithdrawals : 0;
  const stateGrossIncome = grossIncome - ssExclusion - pensionExclusion - qualifiedExclusion;
  const taxableIncome = Math.max(0, stateGrossIncome - adjustedDeduction);
  if (extraParams.detail) extraParams.detail.taxableIncome = taxableIncome;
  return (STATE_TAX_RATES[state] || 0) * taxableIncome;
};

// IMPROVED: RMD calculation with birth year consideration (SECURE 2.0 Act)
// Does IRS Pub 590-B Table II (Joint and Last Survivor) govern instead of Table
// III (Uniform Lifetime)? It does when the spouse is the SOLE designated
// beneficiary and more than 10 years younger. Beneficiary designations are not
// an input to this app, so a married plan assumes the spouse — overwhelmingly
// the common case, and the assumption is stated in the warning this drives.
const rmdUsesJointTable = (pi) =>
  !!(pi && pi.filingStatus === 'married_joint' &&
     typeof pi.myAge === 'number' && typeof pi.spouseAge === 'number' &&
     (pi.myAge - pi.spouseAge) > 10);

// Look up a Table II divisor. Returns undefined when the pair is outside the
// stored slice, so callers fall back to Uniform Lifetime rather than to a
// fabricated number.
const getRmdJointFactor = (ownerAge, spouseAge) => {
  const row = RMD_JOINT_FACTORS[ownerAge];
  if (!row) return undefined;
  const v = row.split(',')[spouseAge - RMD_JOINT_MIN_SPOUSE_AGE];
  const n = v === undefined || v === '' ? NaN : Number(v);
  return Number.isFinite(n) ? n : undefined;
};

// `spouseAge` is optional. Supply it and, when the spouse qualifies as a sole
// beneficiary more than 10 years younger, the larger Table II divisor is used --
// producing the smaller distribution the statute actually requires. Omit it and
// Uniform Lifetime applies, which is the correct table for everyone else.
const calculateRMD = (balance, age, birthYear, spouseAge) => {
  // Determine RMD start age based on birth year (SECURE 2.0 Act rules)
  // Single source of truth — getRmdStartAge handles missing/unknown birthYear (defaults to 75).
  const rmdStartAge = getRmdStartAge(birthYear);

  // No RMD required before start age
  if (age < rmdStartAge) return 0;
  
  // Table II when a sole-beneficiary spouse is more than 10 years younger. The
  // >10 test is what the statute turns on, and it is not redundant with the
  // lookup: at exactly 10 years Table II equals Uniform Lifetime, and inside 10
  // years it would give a SMALLER divisor and so overstate the distribution.
  if (typeof spouseAge === 'number' && (age - spouseAge) > 10) {
    const joint = getRmdJointFactor(Math.min(age, 115), spouseAge);
    if (joint) return balance / joint;
  }

  // Get the divisor from the IRS Uniform Lifetime Table
  // Clamp age to 120 (minimum factor of 1.9)
  const clampedAge = Math.min(age, 120);
  const factor = RMD_FACTORS[clampedAge] || 1.9;
  return balance / factor;
};

// NEW: Calculate taxable portion of Social Security benefits
// Based on IRS Publication 915
const calculateSocialSecurityTaxableAmount = (ssIncome, otherIncome, filingStatus, taxExemptInterest = 0) => {
  // Combined income per IRS Pub 915 = AGI (excluding SS) + tax-exempt interest + 1/2 of SS benefits.
  // Muni-bond holders previously had SS taxability understated because tax-exempt interest
  // was missing from this sum (B1).
  const combinedIncome = otherIncome + (taxExemptInterest || 0) + (ssIncome * 0.5);
  
  // Define thresholds based on filing status
  const thresholds = filingStatus === 'married_joint' 
    ? { base: SS_PROVISIONAL_THRESHOLDS.married_joint.base, max: SS_PROVISIONAL_THRESHOLDS.married_joint.max }
    : filingStatus === 'married_separate'
    ? { base: 0, max: 0 } // Married filing separately has $0 thresholds if living together
    : { base: SS_PROVISIONAL_THRESHOLDS.single.base, max: SS_PROVISIONAL_THRESHOLDS.single.max }; // Single, Head of Household
  
  // Special case: Married filing separately with any combined income means 85% taxable
  if (filingStatus === 'married_separate' && combinedIncome > 0) {
    return Math.min(ssIncome * 0.85, ssIncome);
  }
  
  // Below first threshold: 0% taxable
  if (combinedIncome <= thresholds.base) {
    return 0;
  }
  
  // Between first and second threshold: up to 50% taxable
  if (combinedIncome <= thresholds.max) {
    const taxableAmount = Math.min(
      ssIncome * 0.5,
      (combinedIncome - thresholds.base) * 0.5
    );
    return taxableAmount;
  }
  
  // Above second threshold: up to 85% taxable.
  // Tier-1 contribution is min(0.5*SS, amountAt50) per IRS Pub 915 Worksheet 1 (B4).
  // Pre-fix used amountAt50 unconditionally, over-stating taxable SS in the narrow band
  // where 0.5*SS < amountAt50 AND the outer 85%-of-SS cap doesn't bind.
  const amountAt50Percent = (thresholds.max - thresholds.base) * 0.5;
  const tier1Contribution = Math.min(ssIncome * 0.5, amountAt50Percent);
  const excess = combinedIncome - thresholds.max;
  const taxableAmount = Math.min(
    ssIncome * 0.85,
    tier1Contribution + (excess * 0.85)
  );

  return taxableAmount;
};

// 2026 Long-term Capital Gains Rate Thresholds (IRS Rev. Proc. 2025-32). zeroRate = top of the
// 0% bracket; fifteenRate = top of the 15% bracket (20% applies above). Name kept for stability.
// Single/MFJ/MFS are exact IRS figures; HoH 15%→20% breakpoint is inflation-derived (~$579,700).
const CAPITAL_GAINS_THRESHOLDS_2025 = {
  single: { zeroRate: 49450, fifteenRate: 545500 },
  married_joint: { zeroRate: 98900, fifteenRate: 613700 },
  married_separate: { zeroRate: 49450, fifteenRate: 306850 },
  head_of_household: { zeroRate: 66200, fifteenRate: 579700 }
};

// 2025 — IRS Rev. Proc. 2024-40 §2.03. (The _2025 table above holds 2026.)
const CAPITAL_GAINS_THRESHOLDS_FOR_2025 = {
  single: { zeroRate: 48350, fifteenRate: 533400 },
  married_joint: { zeroRate: 96700, fifteenRate: 600050 },
  married_separate: { zeroRate: 48350, fifteenRate: 300000 },
  head_of_household: { zeroRate: 64750, fifteenRate: 566700 }
};

// 2027 — IRS Rev. Proc. 2026-35 §3.03 (the top of the 0% and 15% rates).
const CAPITAL_GAINS_THRESHOLDS_2027 = {
  single: { zeroRate: 51050, fifteenRate: 563200 },
  married_joint: { zeroRate: 102100, fifteenRate: 633600 },
  married_separate: { zeroRate: 51050, fifteenRate: 316800 },
  head_of_household: { zeroRate: 68350, fifteenRate: 598400 }
};

// Calculate long-term capital gains tax based on taxable income and filing status
// Returns the capital gains tax amount
const calculateCapitalGainsTax = (capitalGains, taxableIncome, filingStatus, yearsFromNow = 0, inflationRate = 0.03) => {
  if (capitalGains <= 0) return 0;
  
 const cg = publishedFor('capitalGains', yearsFromNow, inflationRate);
  const thresholds = cg.table[filingStatus] || cg.table.married_joint;
  const inflationFactor = cg.factor;
  
  // Adjust thresholds for inflation
  const zeroRateThreshold = thresholds.zeroRate * inflationFactor;
  const fifteenRateThreshold = thresholds.fifteenRate * inflationFactor;
  
  // Capital gains "stack" on top of ordinary income to determine the rate
  const incomeBeforeGains = taxableIncome - capitalGains;
  
  let tax = 0;
  let remainingGains = capitalGains;
  
  // 0% bracket
  if (incomeBeforeGains < zeroRateThreshold) {
    const gainsAt0Pct = Math.min(remainingGains, zeroRateThreshold - Math.max(0, incomeBeforeGains));
    remainingGains -= gainsAt0Pct;
    // No tax at 0%
  }
  
  // 15% bracket
  if (remainingGains > 0) {
    const startOfGainsIn15 = Math.max(incomeBeforeGains, zeroRateThreshold);
    const gainsAt15Pct = Math.min(remainingGains, fifteenRateThreshold - startOfGainsIn15);
    if (gainsAt15Pct > 0) {
      tax += gainsAt15Pct * 0.15;
      remainingGains -= gainsAt15Pct;
    }
  }
  
  // 20% bracket
  if (remainingGains > 0) {
    tax += remainingGains * 0.20;
  }
  
  return tax;
};

// Net Investment Income Tax (NIIT) - 3.8% on investment income for high earners
const calculateNIIT = (investmentIncome, magi, filingStatus) => {
  const threshold = NIIT_THRESHOLDS[filingStatus] || NIIT_THRESHOLDS.married_joint;
  
  if (magi <= threshold) return 0;
  
  // NIIT applies to the lesser of: net investment income OR excess MAGI over threshold
  const excessMAGI = magi - threshold;
  const taxableAmount = Math.min(investmentIncome, excessMAGI);
  
  return taxableAmount * 0.038;
};

// ── GOVERNMENT DEFINED-BENEFIT PENSION ESTIMATOR ─────────────────────────────
// Estimates a government pension from the standard formula shared by every major
// U.S. public system:  annual = years of service × multiplier × high-3 salary.
// The result is emitted as a normal pension income stream (nominal at retirement)
// plus the COLA rate and colaStartAge the stream should carry, so the projection
// engine needs no pension-specific logic — it just receives a dollar amount.
//
// Sources: OPM (FERS/CSRS computation), DoD FINRED (military BRS), OPM/FedWeek
// (CSRS tiers), TeacherPensions.org (state final-average-salary formula).

// FERS "diet" COLA: no full CPI pass-through. CPI < 2% → CPI; 2–3% → capped at 2%;
// above 3% → CPI − 1%. Applied only from age 62 (see colaStartAge on the stream).
const dietCola = (cpi) => {
  if (cpi < 0.02) return cpi;
  if (cpi <= 0.03) return 0.02;
  return cpi - 0.01;
};

// System registry. `mult` is a fixed per-year multiplier where one applies; FERS
// and CSRS compute their multiplier from age/service and tiers respectively.
const GOV_PENSION_SYSTEMS = {
  fers:           { label: 'FERS (federal)',                       colaType: 'diet',   colaStartAge: 62 },
  csrs:           { label: 'CSRS (federal, legacy)',               colaType: 'full',   colaStartAge: null },
  military_brs:   { label: 'Military — Blended Retirement System', mult: 0.020, colaType: 'full', colaStartAge: null },
  military_high3: { label: 'Military — legacy High-3',             mult: 0.025, colaType: 'full', colaStartAge: null },
  state:          { label: 'State / local / teacher',             colaType: 'custom', colaStartAge: null },
};

// Project a nominal high-3 (average of the highest 36 consecutive months of base
// pay) to the retirement date from a current salary and annual raise assumption:
// the average of the final three years' salary at retirement.
const projectHigh3 = (currentSalary, salaryGrowth, yearsUntilRetirement) => {
  const n = Math.max(0, yearsUntilRetirement || 0);
  const salAt = (k) => currentSalary * Math.pow(1 + (salaryGrowth || 0), k);
  return (salAt(n) + salAt(Math.max(0, n - 1)) + salAt(Math.max(0, n - 2))) / 3;
};

const estimateGovernmentPension = ({
  system,
  yearsOfService,
  retirementAge,
  currentSalary = 0,
  salaryGrowth = 0.03,
  yearsUntilRetirement = 0,
  high3Direct = null,            // if given (> 0), used as the nominal high-3 at retirement
  stateMultiplier = 0.02,        // used only for system === 'state'
  inflationRate = 0.03,          // drives the derived COLA rate
  survivorElection = false,      // 50% survivor annuity → base reduction
  survivorReductionPct = 0.10,   // standard ~10% for a 50% survivor benefit
} = {}) => {
  const cfg = GOV_PENSION_SYSTEMS[system] || GOV_PENSION_SYSTEMS.state;
  const years = Math.max(0, yearsOfService || 0);

  // 1. High-3 average salary (nominal at retirement).
  const high3 = (high3Direct != null && high3Direct > 0)
    ? high3Direct
    : projectHigh3(currentSalary, salaryGrowth, yearsUntilRetirement);

  // 2. Multiplier → gross annual pension.
  let annual, multiplierUsed;
  if (system === 'fers') {
    multiplierUsed = (retirementAge >= 62 && years >= 20) ? 0.011 : 0.010;
    annual = years * multiplierUsed * high3;
  } else if (system === 'csrs') {
    // Tiered: 1.5% for the first 5 years, 1.75% for the next 5, 2% beyond 10.
    const factor = Math.min(years, 5) * 0.015
      + Math.min(Math.max(years - 5, 0), 5) * 0.0175
      + Math.max(years - 10, 0) * 0.020;
    annual = factor * high3;
    multiplierUsed = years > 0 ? factor / years : 0; // effective blended rate
  } else if (system === 'military_brs' || system === 'military_high3') {
    multiplierUsed = cfg.mult;
    annual = years * multiplierUsed * high3;
  } else { // state / local / teacher — caller supplies the multiplier
    multiplierUsed = stateMultiplier;
    annual = years * multiplierUsed * high3;
  }

  // 3. Survivor election reduces the base annuity.
  if (survivorElection) annual *= (1 - survivorReductionPct);

  // 4. COLA rate the emitted stream should carry.
  let colaRate;
  if (cfg.colaType === 'diet') colaRate = dietCola(inflationRate);
  else colaRate = inflationRate; // 'full' and 'custom' both track CPI by default

  return {
    annualPension: Math.round(annual),
    high3: Math.round(high3),
    multiplierUsed,
    colaRate,
    colaStartAge: cfg.colaStartAge,
  };
};

// FERS Special Retirement Supplement: bridges the gap from a pre-62 retirement
// (at the Minimum Retirement Age with enough service) to age 62, approximating
// the Social Security benefit earned during federal service. OPM's rule of thumb:
//   supplement ≈ (estimated SS benefit at 62) × (years of FERS service ÷ 40).
// No COLA; paid until the month before 62; reduced by an earnings test (not modeled).
const estimateFersSupplement = ({ ssAt62Annual = 0, yearsOfService = 0 } = {}) =>
  Math.round(ssAt62Annual * Math.min(yearsOfService, 40) / 40);

// ============================================================================
// FORM 1040 — CURRENT-YEAR TAX RETURN
// ============================================================================
// computeProjections answers "what does 2041 look like" from six aggregate
// income scalars. That is the right shape for a 40-year plan and the wrong shape
// for a decision you have to make before December 31, where the question is
// which line of an actual return moves and by how much.
//
// This section builds a return at 1040 line granularity from line-item inputs,
// and returns an object whose keys are the REAL form line numbers, so the output
// can be reconciled against a filed return rather than merely believed.
//
// It is deliberately decoupled from computeProjections: pure in, pure out, no
// account balances, no withdrawal solver, no multi-year state. Wiring it into
// year 0 of the projection is a separate step, behind a flag.
//
// SOURCES for every 2026 figure below:
//   IRS Rev. Proc. 2025-32 (2026 inflation adjustments, as amended by OBBBA)
//   P.L. 119-21 (OBBBA) §70102 (SALT), §70105 (§199A), §70425/§70426 (charitable)
//   IRC §469 (passive activity), §704(d) and §731 (partner basis),
//   §1411 (NIIT), §6654 (estimated tax), §199A (QBI), §1211(b) (capital losses)

// ── §199A qualified business income ──────────────────────────────────────────
// Below the threshold the deduction is a flat 20% of QBI. Above threshold +
// phase-in range the W-2 wage/UBIA limit binds fully and an SSTB gets nothing.
// Inside the range both effects phase in proportionally.
//
// OBBBA widened the phase-in range for 2026 from $50k/$100k to $75k/$150k, which
// is why the range end is no longer simply threshold + 50k.
const QBI_THRESHOLD_2026 = {
  single: 201750, married_joint: 403500, married_separate: 201775, head_of_household: 201750,
};
const QBI_PHASEIN_RANGE_2026 = {
  single: 75000, married_joint: 150000, married_separate: 75000, head_of_household: 75000,
};
// 2025 — Rev. Proc. 2024-40 §2.27, with the range before the 2025 law widened it.
const QBI_THRESHOLD_2025 = { single: 197300, married_joint: 394600, married_separate: 197300, head_of_household: 197300 };
const QBI_PHASEIN_RANGE_2025 = { single: 50000, married_joint: 100000, married_separate: 50000, head_of_household: 50000 };
const QBI_DEDUCTION_RATE = 0.20;

// ── Alternative minimum tax (Form 6251) ──────────────────────────────────────
// Rev. Proc. 2024-40 §2.11 and 2025-32 §4.10. It adds back the state and local
// tax deduction, or the standard deduction, so the higher SALT cap brings it
// closer than it was. Married separate has half the joint 28% breakpoint.
const AMT_2025 = { exemption: { single: 88100, married_joint: 137000, married_separate: 68500, head_of_household: 88100 },
  phaseout: { single: 626350, married_joint: 1252700, married_separate: 626350, head_of_household: 626350 }, phaseRate: 0.25, upper: 239100 };
const AMT_2026 = { exemption: { single: 90100, married_joint: 140200, married_separate: 70100, head_of_household: 90100 },
  phaseout: { single: 500000, married_joint: 1000000, married_separate: 500000, head_of_household: 500000 }, phaseRate: 0.50, upper: 244500 };
const alternativeMinimumTax = ({ taxableIncome, addBack, preferential, preferentialTax, regularTax, filingStatus, taxYear, inflationRate = 0.03 }) => {
  const t = taxYear <= 2025 ? AMT_2025 : AMT_2026;
  const ix = taxYear > 2026 ? Math.pow(1 + indexGrowth('chained', inflationRate), taxYear - 2026) : 1;
  const of = (m) => (m[filingStatus] ?? m.single) * ix;
  const income = Math.max(0, taxableIncome) + Math.max(0, addBack);
  const exemption = Math.max(0, of(t.exemption) - t.phaseRate * Math.max(0, income - of(t.phaseout)));
  const base = Math.max(0, income - exemption);
  const upper = t.upper * ix * (filingStatus === 'married_separate' ? 0.5 : 1);
  const at = (x) => 0.26 * Math.min(x, upper) + 0.28 * Math.max(0, x - upper);
  const gains = Math.min(preferential, base);
  const tentative = Math.min(at(base), at(base - gains) + (preferential > 0 ? preferentialTax * gains / preferential : 0));
  return Math.max(0, tentative - regularTax);
};

// ── Schedule 1-A (tax years 2025 to 2028) ────────────────────────────────────
// Tips, overtime and car loan interest. The senior deduction is part of the same
// schedule and comes from seniorDeduction(). Rounding of the phaseout steps is
// the form's: down for tips and overtime, up for car loans.
const scheduleOneA = ({ tips = 0, overtime = 0, carLoanInterest = 0 } = {}, magi, filingStatus, taxYear) => {
  if (taxYear < 2025 || taxYear > 2028) return { tips: 0, overtime: 0, carLoanInterest: 0, total: 0 };
  const joint = filingStatus === 'married_joint', separate = filingStatus === 'married_separate';
  const over = Math.max(0, n_(magi) - (joint ? 300000 : 150000));
  const work = (v, cap) => (separate ? 0 : Math.max(0, Math.min(n_(v), cap) - Math.floor(over / 1000) * 100));
  const t = work(tips, 25000), o = work(overtime, joint ? 25000 : 12500), c = carLoanAllowed(carLoanInterest, magi, filingStatus);
  return { tips: t, overtime: o, carLoanInterest: c, total: t + o + c };
};
const carLoanAllowed = (interest, income, filingStatus) => Math.max(0, Math.min(n_(interest), 10000)
  - Math.ceil(Math.max(0, n_(income) - (filingStatus === 'married_joint' ? 200000 : 100000)) / 1000) * 200);

// Child tax credit and the credit for other dependents: $2,200 and $500, less
// $50 for each $1,000 of income over the threshold. Only the part that offsets
// tax is counted here; the refundable part is not.
const dependentCredit = (children, others, agi, filingStatus) => {
  const over = Math.ceil(Math.max(0, agi - (filingStatus === 'married_joint' ? 400000 : 200000)) / 1000);
  return Math.max(0, n_(children) * 2200 + n_(others) * 500 - over * 50);
};
// OBBBA §70105 minimum: $400 for a taxpayer with at least $1,000 of QBI from an
// active trade or business in which they MATERIALLY PARTICIPATE. A purely passive
// owner does not qualify for the floor, which matters for a K-1 holder who does
// not participate. Both figures index after 2026, not in it.
const QBI_MINIMUM_DEDUCTION = 400;
const QBI_MINIMUM_QBI_REQUIRED = 1000;

// ── SALT (OBBBA §70102) ──────────────────────────────────────────────────────
// The cap went from $10,000 to $40,000 in 2025 and $40,400 in 2026, rising 1% a
// year through 2029, then reverting to $10,000 in 2030. Above a MAGI threshold
// the cap bleeds off at 30 cents per dollar but never below $10,000 — which
// creates a band where an extra dollar of income costs far more than the bracket
// rate, and is exactly the sort of thing a marginal-rate readout must catch.
// ── OFFICIAL FIGURES BY YEAR ─────────────────────────────────────────────────
// Every table above is written in 2026 dollars (BASE_TAX_YEAR). Each autumn
// the IRS, SSA, CMS and HHS publish the next year's figures; once they have,
// that year uses them exactly, and later years grow from the latest published
// year at the rate the law actually indexes that figure by:
//   'chained'  income-tax brackets, deductions, capital-gains thresholds. The
//              IRS has indexed these by chained CPI-U since 2018 (made
//              permanent in 2025), which runs about a quarter point a year
//              below ordinary CPI. Growing them at full inflation understated
//              every future year's tax — about 7% narrower brackets in real
//              terms after 30 years, ignored.
//   'cpi'      IRMAA tiers and premiums, the QCD limit, the poverty line.
//   'wages'    the Social Security wage cap and earnings-test limits, which
//              follow the national average wage index: about a point above
//              inflation in the Trustees' intermediate projection.
//   'fixed'    percentages that are re-set each year rather than indexed: the
//              latest published table stands.
// Years before the first published year shrink from it at the plan's rate.
// To add a year: write its tables beside the 2026 ones and list them here.
const CHAINED_CPI_GAP = 0.0025;
const REAL_WAGE_GROWTH = 0.011;
const PUBLISHED_FIGURES = {
  brackets:       { index: 'chained', years: { 2025: FEDERAL_TAX_BRACKETS_2025, 2026: FEDERAL_TAX_BRACKETS_2026, 2027: FEDERAL_TAX_BRACKETS_2027 } },
  stdDeduction:   { index: 'chained', years: { 2025: STANDARD_DEDUCTION_2025, 2026: STANDARD_DEDUCTION_2026, 2027: STANDARD_DEDUCTION_2027 } },
  age65Deduction: { index: 'chained', years: { 2025: ADDITIONAL_STD_DEDUCTION_65_2025, 2026: ADDITIONAL_STD_DEDUCTION_65_2026, 2027: ADDITIONAL_STD_DEDUCTION_65_2027 } },
  capitalGains:   { index: 'chained', years: { 2025: CAPITAL_GAINS_THRESHOLDS_FOR_2025, 2026: CAPITAL_GAINS_THRESHOLDS_2025, 2027: CAPITAL_GAINS_THRESHOLDS_2027 } },
  irmaa:          { index: 'cpi', years: { 2026: IRMAA_THRESHOLDS_2025, 2027: IRMAA_THRESHOLDS_2027 } },
  partB:          { index: 'cpi', years: { 2026: 202.90, 2027: 209.40 } },
  wageBase:       { index: 'wages', years: { 2025: 176100, 2026: 184500, 2027: 192300 } },
  earningsTest:   { index: 'wages', years: { 2026: { under: 24480, fraYear: 65160 }, 2027: { under: 25560, fraYear: 67920 } } },
  qcd:            { index: 'cpi', years: { 2026: 111000, 2027: 114000 } },
  // A coverage year's credit is measured against the PRIOR year's guidelines.
  fpl:            { index: 'cpi', years: { 2026: ACA_FPL_2025, 2027: ACA_FPL_2026 } },
  acaPercentages: { index: 'fixed', years: { 2026: ACA_APPLICABLE_PCT_2026, 2027: ACA_APPLICABLE_PCT_2027 } },
};
// The growth rate past the last published year, for an index kind.
const indexGrowth = (index, inflationRate = 0.03) => {
  if (index === 'fixed') return 0;
  if (index === 'chained') return inflationRate > 0 ? Math.max(0, inflationRate - CHAINED_CPI_GAP) : inflationRate;
  if (index === 'wages') return inflationRate + REAL_WAGE_GROWTH;
  return inflationRate;
};
// The table that applies `taxIndexYears` after 2026, and the factor its dollar
// amounts scale by: 1 for a published year.
const publishedFor = (name, taxIndexYears = 0, inflationRate = 0.03) => {
  const f = PUBLISHED_FIGURES[name];
  const year = BASE_TAX_YEAR + taxIndexYears;
  if (f.years[year] !== undefined) return { table: f.years[year], factor: 1, year, published: true };
  const ys = Object.keys(f.years).map(Number);
  const first = Math.min(...ys), last = Math.max(...ys);
  if (year > last) {
    return { table: f.years[last], factor: Math.pow(1 + indexGrowth(f.index, inflationRate), year - last),
             year, published: false, from: last };
  }
  return { table: f.years[first], factor: Math.pow(1 + inflationRate, year - first), year, published: false, from: first };
};
// Brackets for a filing status and year, edges already scaled.
const bracketsFor = (filingStatus, taxIndexYears = 0, inflationRate = 0.03) => {
  const { table, factor } = publishedFor('brackets', taxIndexYears, inflationRate);
  const rows = table[filingStatus] || table.married_joint;
  return factor === 1 ? rows : rows.map(b => ({ ...b, min: b.min * factor, max: b.max * factor }));
};
// The latest year with published figures, for anything that says which
// figures a plan is using.
const LATEST_PUBLISHED_TAX_YEAR = Math.max(...Object.keys(PUBLISHED_FIGURES.brackets.years).map(Number));

// Plan contribution limits by year (IRS Notice 2025-67 for 2026, Notice
// 2026-66 for 2027; HSA from Rev. Proc. 2025-19 and 2026-24). These are
// checked against THIS year's contributions, so they are read for the
// calendar year, not projected.
const CONTRIBUTION_LIMITS_BY_YEAR = {
  2025: { deferral: 23500, additions: 70000, catchUp50: 7500, catchUp60to63: 11250, ira: 7000, iraCatchUp: 1000,
          hsaSelf: 4300, hsaFamily: 8550, hsaCatchUp55: 1000, rothCatchUpWages: Infinity },
  2026: { deferral: 24500, additions: 72000, catchUp50: 8000, catchUp60to63: 11250, ira: 7500, iraCatchUp: 1100,
          hsaSelf: 4400, hsaFamily: 8750, hsaCatchUp55: 1000, rothCatchUpWages: 150000 },
  2027: { deferral: 25500, additions: 75000, catchUp50: 8500, catchUp60to63: 11750, ira: 7500, iraCatchUp: 1100,
          hsaSelf: 4500, hsaFamily: 9000, hsaCatchUp55: 1000, rothCatchUpWages: 155000 },
};
const contributionLimitsFor = (year = new Date().getFullYear()) => {
  const ys = Object.keys(CONTRIBUTION_LIMITS_BY_YEAR).map(Number);
  return CONTRIBUTION_LIMITS_BY_YEAR[Math.min(Math.max(year, Math.min(...ys)), Math.max(...ys))];
};

const SALT_CAP_2025 = 40000;
const SALT_CAP_2026 = 40400;
const SALT_CAP_ANNUAL_GROWTH = 0.01;
const SALT_CAP_LAST_ENHANCED_YEAR = 2029;
const SALT_CAP_BASE = 10000;                 // pre-2025 and post-2029
const SALT_PHASEOUT_START_2026 = 505000;     // half for MFS
const SALT_PHASEOUT_RATE = 0.30;

// The enhanced SALT cap and its phaseout threshold for a given tax year, before
// the MAGI phaseout is applied. Returns { cap, phaseoutStart, floor }.
const saltCapSchedule = (taxYear, filingStatus) => {
  const mfs = filingStatus === 'married_separate';
  const half = (v) => (mfs ? v / 2 : v);
  if (!taxYear || taxYear < 2025 || taxYear > SALT_CAP_LAST_ENHANCED_YEAR) {
    return { cap: half(SALT_CAP_BASE), phaseoutStart: Infinity, floor: half(SALT_CAP_BASE) };
  }
  let cap;
  if (taxYear === 2025) cap = SALT_CAP_2025;
  else cap = SALT_CAP_2026 * Math.pow(1 + SALT_CAP_ANNUAL_GROWTH, taxYear - 2026);
  const start = taxYear === 2025
    ? 500000
    : SALT_PHASEOUT_START_2026 * Math.pow(1 + SALT_CAP_ANNUAL_GROWTH, taxYear - 2026);
  return { cap: half(cap), phaseoutStart: half(start), floor: half(SALT_CAP_BASE) };
};

// The SALT cap actually available at a given MAGI.
const saltCapFor = (taxYear, filingStatus, magi = 0) => {
  const { cap, phaseoutStart, floor } = saltCapSchedule(taxYear, filingStatus);
  if (!Number.isFinite(phaseoutStart)) return cap;
  const excess = Math.max(0, (magi || 0) - phaseoutStart);
  return Math.max(floor, cap - SALT_PHASEOUT_RATE * excess);
};

// ── Charitable contributions (OBBBA, effective 2026) ─────────────────────────
// Itemizers lose the first 0.5% of AGI. Non-itemizers gain a deduction of up to
// $1,000 / $2,000 for CASH gifts, allowed alongside the standard deduction.
const CHARITABLE_AGI_FLOOR_RATE = 0.005;
const CHARITABLE_FLOOR_FIRST_YEAR = 2026;
const CHARITABLE_CASH_AGI_LIMIT = 0.60;
const CHARITABLE_NONITEMIZER_LIMIT = {
  single: 1000, married_joint: 2000, married_separate: 1000, head_of_household: 1000,
};

// ── The 35% cap on the benefit of itemizing (OBBBA, effective 2026) ──────────
// A 37%-bracket taxpayer may only take itemized deductions at 35 cents on the
// dollar. Implemented as the statute writes it: reduce total itemized deductions
// by 2/37 of the LESSER of (a) those deductions or (b) the amount by which
// taxable income computed WITH them, plus them back, exceeds the 37% threshold.
const ITEMIZED_BENEFIT_REDUCTION_FRACTION = 2 / 37;
const ITEMIZED_BENEFIT_CAP_FIRST_YEAR = 2026;

// ── Medical expense floor (IRC §213) ─────────────────────────────────────────
const MEDICAL_EXPENSE_AGI_FLOOR = 0.075;

// ── Capital losses (IRC §1211(b)) ────────────────────────────────────────────
// Net capital loss offsets ordinary income only $3,000 a year ($1,500 MFS); the
// rest carries forward indefinitely. The projection engine drops losses entirely
// (calculateCapitalGainsTax returns 0 for a loss), so the carryforward is new.
const CAPITAL_LOSS_ANNUAL_LIMIT = 3000;
const CAPITAL_LOSS_ANNUAL_LIMIT_MFS = 1500;

// ── Self-employment tax (IRC §1401, §1402) ───────────────────────────────────
// Only reached when a K-1 reports box 14A. A limited partner's distributive share
// is not self-employment income, so for a passive partnership interest this stays
// zero — but a general-partner or guaranteed-payment allocation would land here,
// and silently ignoring box 14A would understate the bill by ~15%.
const SE_NET_EARNINGS_FACTOR = 0.9235;
const SE_TAX_SS_RATE = 0.124;
const SE_TAX_MEDICARE_RATE = 0.029;
const SE_TAX_DEDUCTIBLE_SHARE = 0.50;

// ── Estimated tax safe harbor (IRC §6654) ────────────────────────────────────
// No penalty if payments reach the LESSER of 90% of this year's tax or 100% of
// last year's (110% when last year's AGI topped $150,000). Withholding counts as
// paid ratably across the year no matter when it was withheld — which is why a
// December withholding bump can cure a shortfall that a Q4 estimated payment
// cannot. Also no penalty when the balance due is under $1,000.
const SAFE_HARBOR_CURRENT_YEAR_RATE = 0.90;
const SAFE_HARBOR_PRIOR_YEAR_RATE = 1.00;
const SAFE_HARBOR_PRIOR_YEAR_RATE_HIGH_AGI = 1.10;
const SAFE_HARBOR_HIGH_AGI_THRESHOLD = 150000;      // half for MFS
const UNDERPAYMENT_DE_MINIMIS = 1000;
// §6621 underpayment rate. Recalculated quarterly by the IRS; 7% has been the
// standing figure. Used only to size the penalty, never to decide whether one
// applies, so a stale rate misstates a dollar amount and not a conclusion.
const UNDERPAYMENT_PENALTY_RATE = 0.07;

const n_ = (v) => (Number.isFinite(v) ? v : 0);

// ── K-1 box routing ──────────────────────────────────────────────────────────
// A partnership K-1 does NOT land on one line. Only boxes 1 and 2 reach Schedule
// E Part II; the portfolio boxes are routed to the same 1040 lines they would
// occupy if a broker had reported them, and box 19 is not income at all.
//
// Treating a K-1 as a single "business income" number — the natural shortcut —
// taxes qualified dividends at ordinary rates, hides long-term gains from the
// preferential brackets, and puts portfolio income into the passive-activity
// netting where it does not belong (§469(e)(1) excludes it). Each of those
// errors moves the answer in a different direction, so they do not cancel.
const routeK1 = (k1) => {
  const b = (k1 && k1.boxes) || {};
  return {
    // Schedule E Part II — trade or business and rental. Subject to §469.
    scheduleE: n_(b.b1_ordinaryBusiness) + n_(b.b2_rental) + n_(b.b3_otherRental) + n_(b.b11_otherIncome)
             - n_(b.b12_section179) - n_(b.b13_deductions) + Math.min(0, n_(b.b10_section1231)),
    // Guaranteed payments and royalties are never passive.
    nonPassive: n_(b.b4c_guaranteed) + n_(b.b7_royalties),
    royalties: n_(b.b7_royalties),
    // Portfolio income — its own 1040 lines, never passive under §469(e)(1).
    interest: n_(b.b5_interest),
    ordinaryDividends: n_(b.b6a_ordinaryDiv),
    qualifiedDividends: n_(b.b6b_qualifiedDiv),
    shortTermGain: n_(b.b8_shortTermGain),
    // A net §1231 gain is taxed as a long-term gain; a loss is ordinary, above.
    longTermGain: n_(b.b9a_longTermGain) + Math.max(0, n_(b.b10_section1231)),
    // Schedule SE — blank for a limited partner, present for a general partner.
    seEarnings: n_(b.b14a_seEarnings),
    // Cash out. Not income; reduces basis and can trigger §731 gain.
    distributions: n_(b.b19_distributions),
    // §199A attributes.
    // Box 20 code Z when the K-1 has it. Until then, for a business its owner says
    // qualifies, the income in boxes 1 and 2 less box 13 is the usual measure.
    qbi: n_(b.b20z_qbi) || (k1 && k1.qbiQualifies
      ? n_(b.b1_ordinaryBusiness) + n_(b.b2_rental) - n_(b.b12_section179) - n_(b.b13_deductions) : 0),
    qbiEstimated: !n_(b.b20z_qbi) && !!(k1 && k1.qbiQualifies),
    qbiW2Wages: n_(b.b20z_w2Wages),
    qbiUbia: n_(b.b20z_ubia),
    isSSTB: !!b.isSSTB,
  };
};

// ── Partner outside basis: IRC §705, §731, §704(d) ───────────────────────────
// Order is prescribed and is not commutative: basis is increased by income
// FIRST, then reduced by distributions, and only then are losses allowed to the
// extent of what remains. Running distributions before income would manufacture
// §731 gain that the statute does not impose, and would suspend losses that are
// in fact allowable.
//
// Returns the allowed loss, any §731 capital gain, the closing basis, and the
// amount of loss suspended for lack of basis (a separate limitation from §469 —
// a loss can clear §704(d) and still be trapped by passive-activity rules).
const applyPartnerBasis = ({ basisKnown = true, basisStart = 0, income = 0, distributions = 0, loss = 0 }) => {
  let basis = n_(basisStart) + Math.max(0, n_(income));
  const dist = Math.max(0, n_(distributions));
  // §731(a)(1): cash out beyond basis is gain from the sale of the interest.
  // With no starting basis entered there is no telling, so nothing is taxed.
  const beyondBasis = Math.max(0, dist - basis);
  const section731Gain = basisKnown ? beyondBasis : 0;
  basis = Math.max(0, basis - dist);
  // §704(d): loss allowed only to the extent of remaining basis.
  const lossClaimed = Math.max(0, n_(loss));
  const lossAllowed = Math.min(lossClaimed, basis);
  const lossSuspendedForBasis = lossClaimed - lossAllowed;
  basis -= lossAllowed;
  return {
    basisEnd: basis,
    section731Gain,
    beyondIncome: basisKnown ? 0 : beyondBasis,
    lossAllowed,
    lossSuspendedForBasis,
  };
};

// ── Passive activity losses: IRC §469 ────────────────────────────────────────
// Passive losses may offset passive income and nothing else; the excess suspends
// and carries forward until there is passive income to absorb it or the activity
// is disposed of. With two K-1s this is not academic — a loss on one genuinely
// shelters income on the other, and netting them is the whole point.
//
// Non-passive (materially participating) activities are NOT part of this netting;
// their income and losses go straight to Schedule E.
const applyPassiveLossRules = (activities = [], suspendedCarryforward = 0) => {
  let passiveIncome = 0, passiveLoss = 0, nonPassiveNet = 0;
  for (const a of activities) {
    const amt = n_(a.amount);
    if (!a.isPassive) { nonPassiveNet += amt; continue; }
    if (amt >= 0) passiveIncome += amt; else passiveLoss += -amt;
  }
  // Prior suspended losses queue up behind this year's.
  const totalLoss = passiveLoss + Math.max(0, n_(suspendedCarryforward));
  const lossAllowed = Math.min(totalLoss, passiveIncome);
  const suspendedEnd = totalLoss - lossAllowed;
  return {
    passiveIncome,
    passiveLossCurrent: passiveLoss,
    passiveLossAllowed: lossAllowed,
    suspendedCarryforwardEnd: suspendedEnd,
    // What actually reaches Schedule E / AGI this year.
    netPassiveToAGI: passiveIncome - lossAllowed,
    nonPassiveNet,
  };
};

// ── Schedule D: netting and the §1211(b) limit ───────────────────────────────
// Short and long net separately, then against each other. A net loss deducts
// only $3,000 ($1,500 MFS) against ordinary income; the rest carries forward and
// keeps its character. The projection engine discards losses outright, so a
// carryforward is new behavior rather than a refinement.
const computeScheduleD = ({ shortTerm = 0, longTerm = 0,
                            shortTermCarryforward = 0, longTermCarryforward = 0,
                            filingStatus = 'married_joint' } = {}) => {
  const st = n_(shortTerm) - Math.max(0, n_(shortTermCarryforward));
  const lt = n_(longTerm) - Math.max(0, n_(longTermCarryforward));
  const net = st + lt;
  const limit = filingStatus === 'married_separate'
    ? CAPITAL_LOSS_ANNUAL_LIMIT_MFS : CAPITAL_LOSS_ANNUAL_LIMIT;

  if (net >= 0) {
    // Only LONG-term gain gets preferential rates. A net gain made up of
    // short-term gain offset by long-term loss is entirely ordinary.
    const preferential = Math.max(0, Math.min(net, lt));
    return {
      netGainOrLoss: net,
      reportedOnLine7: net,
      preferentialGain: preferential,
      shortTermOrdinaryGain: net - preferential,
      lossDeductedAgainstOrdinary: 0,
      shortTermCarryforwardEnd: 0,
      longTermCarryforwardEnd: 0,
    };
  }

  const deductible = Math.min(-net, limit);
  const remaining = -net - deductible;
  // Carryforward keeps its character; the allowed loss comes off short-term first.
  const stLoss = Math.max(0, -st), ltLoss = Math.max(0, -lt);
  const stUsed = Math.min(stLoss, deductible);
  const ltUsed = Math.min(ltLoss, deductible - stUsed);
  return {
    netGainOrLoss: net,
    reportedOnLine7: -deductible,
    preferentialGain: 0,
    shortTermOrdinaryGain: 0,
    lossDeductedAgainstOrdinary: deductible,
    shortTermCarryforwardEnd: Math.max(0, stLoss - stUsed),
    longTermCarryforwardEnd: Math.max(0, ltLoss - ltUsed),
    unusedLoss: remaining,
  };
};

// ── §199A qualified business income deduction ────────────────────────────────
// Per-business: tentative 20% of QBI, then two limits that switch on above a
// taxable-income threshold — the W-2 wage/UBIA cap, and outright denial for a
// specified service trade or business. Inside the phase-in range both apply
// proportionally rather than all at once.
//
// `taxableIncomeBeforeQBI` is 1040 line 11 minus line 12 — the deduction is
// computed on income that already reflects the standard or itemized deduction,
// so it cannot be evaluated before line 12 is settled.
const qbiDeduction = ({ businesses = [], reitDividends = 0, taxableIncomeBeforeQBI = 0, netCapitalGain = 0,
                        filingStatus = 'married_joint', taxYear = BASE_TAX_YEAR,
                        yearsFromNow = 0, inflationRate = 0.03 } = {}) => {
  // Chained CPI, as the IRS indexes them (see PUBLISHED_FIGURES).
  const old = taxYear <= 2025;
  const qbiIndex = old ? 1 : Math.pow(1 + indexGrowth('chained', inflationRate), yearsFromNow);
  const thresholds = old ? QBI_THRESHOLD_2025 : QBI_THRESHOLD_2026, ranges = old ? QBI_PHASEIN_RANGE_2025 : QBI_PHASEIN_RANGE_2026;
  const threshold = (thresholds[filingStatus] ?? thresholds.married_joint) * qbiIndex;
  const range = (ranges[filingStatus] ?? ranges.married_joint) * qbiIndex;

  const excess = Math.max(0, n_(taxableIncomeBeforeQBI) - threshold);
  // 0 below the threshold, 1 at or above the top of the range.
  const phase = range > 0 ? Math.min(1, excess / range) : (excess > 0 ? 1 : 0);

  // A qualified business LOSS is not simply ignored: §199A(c)(1) works on the NET
  // amount, and Reg. §1.199A-1(d)(2)(iii) allocates a net negative against the
  // positive businesses in proportion to their QBI before any per-business limit
  // is applied. Dropping loss businesses instead — the obvious shortcut — would
  // here have deducted 20% of $85,000 rather than of $67,000, overstating the
  // deduction by $3,600 and the refund with it. A net negative overall produces
  // no deduction and carries to next year.
  let positiveQBI = 0, negativeQBI = 0, anyMaterialParticipation = false;
  for (const b of businesses) {
    const q = n_(b.qbi);
    if (b.materiallyParticipates) anyMaterialParticipation = true;
    if (q >= 0) positiveQBI += q; else negativeQBI += -q;
  }
  const totalQBI = positiveQBI - negativeQBI;
  const offsetShare = positiveQBI > 0 ? Math.min(1, negativeQBI / positiveQBI) : 0;

  let total = 0;
  const detail = [];

  for (const b of businesses) {
    const rawQBI = n_(b.qbi);
    if (rawQBI <= 0) {
      detail.push({ label: b.label, qbi: rawQBI, deduction: 0,
                    reason: 'qualified business loss — netted against the other businesses' });
      continue;
    }
    // This business's QBI after absorbing its share of the aggregate loss.
    const qbi = rawQBI * (1 - offsetShare);
    const tentative = qbi * QBI_DEDUCTION_RATE;

    // W-2 wage / UBIA cap: the greater of 50% of wages, or 25% of wages plus
    // 2.5% of unadjusted basis. Phases in across the range rather than binding
    // at a cliff.
    const wageCap = Math.max(n_(b.w2Wages) * 0.50, n_(b.w2Wages) * 0.25 + n_(b.ubia) * 0.025);
    const wageLimited = Math.min(tentative, wageCap);
    const afterWageLimit = tentative - (tentative - wageLimited) * phase;

    // SSTB: fully allowed below the threshold, fully denied above the range.
    const afterSSTB = b.isSSTB ? afterWageLimit * (1 - phase) : afterWageLimit;

    total += Math.max(0, afterSSTB);
    detail.push({
      label: b.label, qbi, qbiBeforeLossOffset: rawQBI, tentative, wageCap,
      deduction: Math.max(0, afterSSTB),
      sstbPhasedOut: !!b.isSSTB && phase > 0,
      wageLimitBinding: phase > 0 && wageCap < tentative,
    });
  }

  // OBBBA §70105 floor: $400 for at least $1,000 of QBI from an active business
  // the taxpayer materially participates in. A purely passive partner does not
  // qualify — which is the common case for a K-1 held as an investment.
  const floorApplies = taxYear >= 2026
    && anyMaterialParticipation
    && totalQBI >= QBI_MINIMUM_QBI_REQUIRED;
  if (floorApplies) total = Math.max(total, QBI_MINIMUM_DEDUCTION);
  // REIT dividends (1099-DIV box 5) get 20% with no wage limit.
  const reitPart = Math.max(0, n_(reitDividends)) * QBI_DEDUCTION_RATE;
  total += reitPart;

  // Overall cap: 20% of taxable income excluding net capital gain.
  const overallCap = Math.max(0, (n_(taxableIncomeBeforeQBI) - Math.max(0, n_(netCapitalGain)))) * QBI_DEDUCTION_RATE;
  const deduction = Math.min(total, overallCap);

  return {
    deduction: Math.max(0, deduction),
    beforeOverallCap: total,
    overallCap,
    threshold, phaseInRange: range, phase,
    netQBI: totalQBI,
    limitPhase: phase,   // 0: income below the threshold, so wages and property do not matter
    positiveQBI, negativeQBI, lossOffsetShare: offsetShare,
    // §199A(c)(2): a net qualified business loss carries to next year.
    negativeQBICarryforward: Math.max(0, -totalQBI),
    reitPart,
    minimumApplied: floorApplies && total - reitPart === QBI_MINIMUM_DEDUCTION,
    businesses: detail,
  };
};

// ── Estimated tax safe harbor: IRC §6654 ─────────────────────────────────────
// The requirement is the LESSER of the two tests, not the greater — a common and
// expensive misreading, since the prior-year test is usually the cheaper one and
// is the only one you can compute with certainty before the year ends.
const safeHarborRequirement = ({ currentTotalTax = 0, priorTotalTax = null, priorAGI = null,
                                 filingStatus = 'married_joint', paymentsToDate = 0,
                                 balanceDue = 0 } = {}) => {
  const currentTest = n_(currentTotalTax) * SAFE_HARBOR_CURRENT_YEAR_RATE;
  const highAGIThreshold = filingStatus === 'married_separate'
    ? SAFE_HARBOR_HIGH_AGI_THRESHOLD / 2 : SAFE_HARBOR_HIGH_AGI_THRESHOLD;

  let priorTest = null, priorRate = null;
  if (priorTotalTax !== null && priorTotalTax !== undefined) {
    priorRate = (priorAGI !== null && priorAGI !== undefined && priorAGI > highAGIThreshold)
      ? SAFE_HARBOR_PRIOR_YEAR_RATE_HIGH_AGI : SAFE_HARBOR_PRIOR_YEAR_RATE;
    priorTest = n_(priorTotalTax) * priorRate;
  }

  const required = priorTest === null ? currentTest : Math.min(currentTest, priorTest);
  const basis = priorTest === null
    ? '90% of current year (no prior-year return entered)'
    : (priorTest <= currentTest
        ? `${Math.round(priorRate * 100)}% of prior-year tax`
        : '90% of current-year tax');

  const shortfall = Math.max(0, required - n_(paymentsToDate));
  // §6654(e)(1): no penalty when the balance due is under $1,000.
  const deMinimis = Math.abs(n_(balanceDue)) < UNDERPAYMENT_DE_MINIMIS;
  return {
    required, basis, priorRate,
    currentYearTest: currentTest,
    priorYearTest: priorTest,
    paidToDate: n_(paymentsToDate),
    shortfall: deMinimis ? 0 : shortfall,
    rawShortfall: shortfall,
    deMinimis,
    // Rough sizing only — the real Form 2210 runs quarter by quarter.
    estimatedPenalty: deMinimis ? 0 : shortfall * UNDERPAYMENT_PENALTY_RATE * 0.5,
    satisfied: shortfall <= 0 || deMinimis,
  };
};

// ── Schedule A, and the standard-vs-itemized decision ────────────────────────
// Built even when the standard deduction wins, because with the SALT cap at
// $40,400 for 2026 rather than $10,000, a household that has always taken the
// standard deduction may now be better off itemizing without anything prompting
// them to check. Reporting both figures makes that a computed conclusion.
const computeScheduleA = ({ stateIncomeTax = 0, stateSalesTax = 0, propertyTax = 0,
                            mortgageInterest = 0, charitableCash = 0, charitableNonCash = 0,
                            medicalExpenses = 0, otherItemized = 0,
                            agi = 0, filingStatus = 'married_joint',
                            taxYear = BASE_TAX_YEAR } = {}) => {
  // §164(b)(6): income OR sales tax, not both, plus property tax — then capped.
  const saltPaid = Math.max(n_(stateIncomeTax), n_(stateSalesTax)) + n_(propertyTax);
  const saltCap = saltCapFor(taxYear, filingStatus, agi);
  const saltDeductible = Math.min(saltPaid, saltCap);

  // §213: medical only above 7.5% of AGI.
  const medicalDeductible = Math.max(0, n_(medicalExpenses) - n_(agi) * MEDICAL_EXPENSE_AGI_FLOOR);

  // OBBBA: 0.5% of AGI floor on charitable, and the 60%-of-AGI cash ceiling.
  const charitableTotal = n_(charitableCash) + n_(charitableNonCash);
  const charFloor = taxYear >= CHARITABLE_FLOOR_FIRST_YEAR ? n_(agi) * CHARITABLE_AGI_FLOOR_RATE : 0;
  const charCeiling = n_(agi) * CHARITABLE_CASH_AGI_LIMIT;
  const charitableDeductible = Math.max(0, Math.min(charitableTotal - charFloor, charCeiling));

  const total = saltDeductible + medicalDeductible + charitableDeductible
              + n_(mortgageInterest) + n_(otherItemized);

  return {
    saltPaid, saltCap, saltDeductible, saltCapBinding: saltPaid > saltCap,
    medicalDeductible,
    charitableTotal, charitableFloor: charFloor, charitableDeductible,
    mortgageInterest: n_(mortgageInterest),
    otherItemized: n_(otherItemized),
    total,
  };
};

// The 35% benefit cap, applied after the itemized total is known. Written as the
// statute does: 2/37 of the lesser of the deductions themselves or the amount by
// which income exceeds the 37% threshold.
const applyItemizedBenefitCap = (itemizedTotal, agi, filingStatus, taxYear, yearsFromNow, inflationRate) => {
  if (!taxYear || taxYear < ITEMIZED_BENEFIT_CAP_FIRST_YEAR) return { reduction: 0, allowed: itemizedTotal };
  const brackets = bracketsFor(filingStatus, yearsFromNow, inflationRate);
  const topStart = brackets[brackets.length - 1].min;
  const taxableWithDeductions = Math.max(0, n_(agi) - n_(itemizedTotal));
  const overTop = Math.max(0, taxableWithDeductions + n_(itemizedTotal) - topStart);
  const reduction = ITEMIZED_BENEFIT_REDUCTION_FRACTION * Math.min(n_(itemizedTotal), overTop);
  return { reduction, allowed: Math.max(0, n_(itemizedTotal) - reduction), topBracketStart: topStart };
};

// ── Schedule SE ──────────────────────────────────────────────────────────────
// Reached only when a K-1 reports box 14A. The wage base is shared with W-2
// employment and W-2 wages consume it FIRST, so a high earner with a general-
// partner allocation owes only the 2.9% Medicare piece on it — computing SE tax
// without netting out W-2 Social Security wages overstates the bill by 12.4% of
// the overlap.
const computeScheduleSE = (seEarnings, w2SocialSecurityWages, yearsFromNow = 0, inflationRate = 0.03) => {
  const net = Math.max(0, n_(seEarnings)) * SE_NET_EARNINGS_FACTOR;
  if (net <= 0) return { netEarnings: 0, socialSecurity: 0, medicare: 0, total: 0, deductibleHalf: 0 };
  const wb = publishedFor('wageBase', yearsFromNow, inflationRate);
  const wageBase = wb.table * wb.factor;
  const baseRemaining = Math.max(0, wageBase - Math.max(0, n_(w2SocialSecurityWages)));
  const ssPortion = Math.min(net, baseRemaining) * SE_TAX_SS_RATE;
  const medicarePortion = net * SE_TAX_MEDICARE_RATE;
  const total = ssPortion + medicarePortion;
  return {
    netEarnings: net,
    socialSecurity: ssPortion,
    medicare: medicarePortion,
    total,
    deductibleHalf: total * SE_TAX_DEDUCTIBLE_SHARE,
    wageBaseRemaining: baseRemaining,
  };
};

// ── ALABAMA FORM 40 ──────────────────────────────────────────────────────────
// The return itself, line for line, from the 2025 Form 40 and its booklet. It
// differs from the federal return in ways that matter: Social Security, employer
// pensions and US bond interest are not taxed; Social Security and Medicare tax
// withheld are an ITEMIZED deduction; medical counts above 4% of income, not
// 7.5%; and the federal tax itself is deducted (Form 1040 line 22 plus the net
// investment income tax, per the booklet's worksheet).
const ALABAMA_MEDICAL_FLOOR = 0.04;
const computeAlabamaForm40 = ({ base = 0, retirement = 0, ages = [], wages = 0, interestAndDividends = 0, ded = {}, w2 = {},
                                federalTax = 0, niit = 0, dependents = 0, filingStatus = 'married_joint' }) => {
  const seniors = (filingStatus === 'married_joint' ? ages.slice(0, 2) : ages.slice(0, 1)).filter(a => a >= 65).length;
  const agi = base - Math.min(seniors * ALABAMA_OVER_65_RETIREMENT_EXCLUSION, Math.max(0, retirement));
  const itemized = {
    medical: Math.max(0, n_(ded.medicalExpenses) - Math.max(0, agi) * ALABAMA_MEDICAL_FLOOR),
    propertyTax: n_(ded.propertyTax),
    // What comes back as a federal payment is not deducted here as well.
    fica: Math.max(0, n_(w2.ficaWithheld) - n_(w2.excessSocialSecurity) - n_(w2.additionalMedicareWithheld)),
    localTax: n_(w2.localTax),
    interest: n_(ded.mortgageInterest) + carLoanAllowed(ded.carLoanInterest, agi, filingStatus),
    charity: n_(ded.charitableCash) + n_(ded.charitableNonCash),
  };
  itemized.total = Object.values(itemized).reduce((s, v) => s + v, 0);
  const standard = getAlabamaStandardDeduction(agi, filingStatus);
  const deduction = Math.max(itemized.total, standard);
  const federal = Math.max(0, federalTax + niit);
  const exemption = ALABAMA_PERSONAL_EXEMPTION[filingStatus] ?? 1500;
  const dependentExemption = dependents * (agi <= 50000 ? 1000 : agi <= 100000 ? 500 : 300);
  const taxable = Math.max(0, agi - deduction - federal - exemption - dependentExemption);
  // Over $100,000 the booklet's worksheet starts from the table's last row, $2 less.
  const tax = applyStateBrackets(taxable, ALABAMA_TAX_BRACKETS[filingStatus] || ALABAMA_TAX_BRACKETS.single, 1) - (taxable > 100000 ? 2 : 0);
  const L = (label, amount) => ({ label, amount: Math.round(amount * 100) / 100 });
  return {
    tax, taxable, itemized, standard, which: itemized.total > standard ? 'itemized' : 'standard',
    lines: {
      '5b': L('Wages', wages),
      '6': L('Interest and dividends', interestAndDividends),
      '10': L('Alabama adjusted gross income', agi),
      '11': L(itemized.total > standard ? 'Itemized deductions' : 'Standard deduction', deduction),
      '12': L('Federal tax deduction', federal),
      '13': L('Personal exemption', exemption),
      '14': L('Dependent exemption', dependentExemption),
      '16': L('Taxable income', taxable),
      '17': L('Alabama tax', tax),
    },
  };
};

// ============================================================================
// computeTaxReturn — the whole return, in form order
// ============================================================================
// Input is line-item and every field is optional; anything absent is zero, so a
// caller can start with wages alone and add detail as it arrives. Output keys
// are real 1040 line numbers.
//
//   situation = {
//     taxYear, filingStatus, state, inflationRate,
//     people: [{ age65, blind }],
//     w2: { wages, federalWithheld, stateWithheld, socialSecurityWages,
//           medicareWages, socialSecurityWithheld, medicareWithheld },
//     income: { taxableInterest, taxExemptInterest, ordinaryDividends,
//               qualifiedDividends, iraDistributions, pensions,
//               socialSecurityBenefits, shortTermGain, longTermGain,
//               shortTermLossCarryforward, longTermLossCarryforward, otherIncome },
//     k1s: [ { label, isPassive, materiallyParticipates, basisStart,
//              suspendedLossCarryforward, boxes: {...} } ],
//     adjustments: { deductibleIRA, hsaDeduction, studentLoanInterest, other },
//     deductions: { mode: 'auto'|'standard'|'itemized', ...Schedule A inputs },
//     payments: { estimatedFederal, estimatedState },
//     priorYear: { agi, totalTax },
//   }
const computeTaxReturn = (situation = {}) => {
  const taxYear = situation.taxYear || BASE_TAX_YEAR;
  const filingStatus = situation.filingStatus || 'married_joint';
  const inflationRate = situation.inflationRate ?? 0.03;
  const yearsFromNow = taxYear - BASE_TAX_YEAR;
  const state = situation.state || 'None';

  const w2 = situation.w2 || {};
  const inc = situation.income || {};
  const adj = situation.adjustments || {};
  const ded = situation.deductions || {};
  const pay = situation.payments || {};
  const prior = situation.priorYear || {};
  const cred = situation.credits || {};
  const k1s = situation.k1s || [];
  const diagnostics = [];

  // ── Step 1: route every K-1 and settle basis before anything reaches AGI ───
  const k1Detail = [];
  let k1Interest = 0, k1OrdDiv = 0, k1QualDiv = 0, k1STCG = 0, k1LTCG = 0;
  let k1SEEarnings = 0, section731Gain = 0, k1Royalties = 0;
  const passiveActivities = [];
  const qbiBusinesses = [];

  for (const k1 of k1s) {
    const r = routeK1(k1);
    k1Interest += r.interest;
    k1OrdDiv += r.ordinaryDividends;
    k1QualDiv += r.qualifiedDividends;
    k1STCG += r.shortTermGain;
    k1LTCG += r.longTermGain;
    k1SEEarnings += r.seEarnings;

    // Basis moves on ALL income, not just the Schedule E piece.
    const totalIncomeItems = Math.max(0, r.scheduleE) + Math.max(0, r.nonPassive) + r.interest + r.ordinaryDividends
                           + Math.max(0, r.shortTermGain) + Math.max(0, r.longTermGain);
    const lossItems = Math.max(0, -r.scheduleE);
    const basis = applyPartnerBasis({
      basisStart: n_(k1.basisStart), basisKnown: k1.basisStart !== null,
      income: totalIncomeItems,
      distributions: r.distributions,
      loss: lossItems,
    });
    section731Gain += basis.section731Gain;

    // Only the amount that survived §704(d) is exposed to §469.
    const scheduleEAfterBasis = r.scheduleE >= 0 ? r.scheduleE : -basis.lossAllowed;
    passiveActivities.push({
      label: k1.label, isPassive: k1.isPassive !== false, amount: scheduleEAfterBasis,
    });
    if (r.nonPassive) passiveActivities.push({ label: k1.label, isPassive: false, amount: r.nonPassive });
    k1Royalties += r.royalties;
    if (r.qbi !== 0) {
      qbiBusinesses.push({
        label: k1.label, qbi: r.qbi, w2Wages: r.qbiW2Wages, ubia: r.qbiUbia,
        isSSTB: r.isSSTB, materiallyParticipates: !!k1.materiallyParticipates,
      });
    }

    if (basis.lossSuspendedForBasis > 0) {
      diagnostics.push({ severity: 'warning', code: 'basis-limited',
        message: `${k1.label || 'K-1'}: $${Math.round(basis.lossSuspendedForBasis).toLocaleString()} of loss exceeds your outside basis and is suspended under §704(d).` });
    }
    if (basis.beyondIncome > 0) {
      diagnostics.push({ severity: 'warning', code: 'basis-needed',
        message: `${k1.label || 'K-1'}: you received $${Math.round(basis.beyondIncome).toLocaleString()} more than this year's income. Enter your basis at the start of the year; anything beyond it is taxable gain.` });
    }
    if (basis.section731Gain > 0) {
      diagnostics.push({ severity: 'warning', code: 'section-731-gain',
        message: `${k1.label || 'K-1'}: distributions exceeded basis by $${Math.round(basis.section731Gain).toLocaleString()}, which is taxable capital gain under §731.` });
    }
    k1Detail.push({
      label: k1.label, isPassive: k1.isPassive !== false,
      routed: r, basis,
      taxableShare: r.scheduleE + r.nonPassive + r.interest + r.ordinaryDividends + r.shortTermGain + r.longTermGain,
      cashDistributed: r.distributions,
    });
  }

  // ── Step 2: §469 netting across the K-1s ──────────────────────────────────
  const suspendedStart = k1s.reduce((s, k) => s + n_(k.suspendedLossCarryforward), 0);
  const pal = applyPassiveLossRules(passiveActivities, suspendedStart);
  const scheduleENet = pal.netPassiveToAGI + pal.nonPassiveNet;
  if (pal.suspendedCarryforwardEnd > 0) {
    diagnostics.push({ severity: 'info', code: 'passive-loss-suspended',
      message: `$${Math.round(pal.suspendedCarryforwardEnd).toLocaleString()} of passive loss is suspended under §469 and carries forward.` });
  }

  // ── Step 3: Schedule D ────────────────────────────────────────────────────
  const schedD = computeScheduleD({
    shortTerm: n_(inc.shortTermGain) + k1STCG,
    longTerm: n_(inc.longTermGain) + k1LTCG + section731Gain,
    shortTermCarryforward: inc.shortTermLossCarryforward,
    longTermCarryforward: inc.longTermLossCarryforward,
    filingStatus,
  });

  // ── Step 4: income lines ──────────────────────────────────────────────────
  const wages = n_(w2.wages);
  const taxableInterest = n_(inc.taxableInterest) + k1Interest;
  const taxExemptInterest = n_(inc.taxExemptInterest);
  const ordinaryDividends = n_(inc.ordinaryDividends) + k1OrdDiv;
  const qualifiedDividends = n_(inc.qualifiedDividends) + k1QualDiv;
  const iraDistributions = n_(inc.iraDistributions);
  const pensions = n_(inc.pensions);
  const ssBenefits = n_(inc.socialSecurityBenefits);

  const scheduleOneIncome = scheduleENet + n_(inc.otherIncome);

  // Provisional income for §86 excludes the SS itself and adds back tax-exempt
  // interest. Reuses the projection engine's implementation, including the
  // tax-exempt add-back the projection loop never actually supplies.
  const otherIncomeForSS = wages + taxableInterest + ordinaryDividends
                         + iraDistributions + pensions
                         + schedD.reportedOnLine7 + scheduleOneIncome;
  const taxableSS = calculateSocialSecurityTaxableAmount(
    ssBenefits, otherIncomeForSS, filingStatus, taxExemptInterest);

  const totalIncome = wages + taxableInterest + ordinaryDividends + iraDistributions
                    + pensions + taxableSS + schedD.reportedOnLine7 + scheduleOneIncome;

  // ── Step 5: Schedule 1 Part II adjustments ────────────────────────────────
  const scheduleSE = computeScheduleSE(k1SEEarnings, n_(w2.socialSecurityWages), yearsFromNow, inflationRate);
  const adjustments = n_(adj.deductibleIRA) + n_(adj.hsaDeduction)
                    + n_(adj.studentLoanInterest) + n_(adj.educator) + n_(adj.other)
                    + scheduleSE.deductibleHalf;

  const agi = totalIncome - adjustments;

  // ── Step 6: line 12, standard vs itemized ─────────────────────────────────
  // `people` accepts either an explicit age or a plain age65 flag, so a caller
  // that only knows "we are both over 65" does not have to invent birthdays.
  const people = situation.people || [];
  const ageOf = (i) => {
    const p = people[i];
    if (!p) return 0;
    if (Number.isFinite(p.age)) return p.age;
    return p.age65 ? 65 : 0;
  };
  const age65Count = people.filter(p => p && (p.age65 || (Number.isFinite(p.age) && p.age >= 65))).length;
  const standardDeduction = getFederalDeduction(filingStatus, yearsFromNow, inflationRate, { age65Count });
  // Schedule 1-A is taken with either deduction, so it is not part of the choice.
  const senior = filingStatus === 'married_separate' ? 0
    : seniorDeduction(Math.min(age65Count, filingStatus === 'married_joint' ? 2 : 1), taxYear, agi, filingStatus);
  const oneA = scheduleOneA(ded, agi, filingStatus, taxYear);
  const additionalDeductions = senior + oneA.total;

  const schedA = computeScheduleA({
    ...ded, agi, filingStatus, taxYear,
    // Paid during the year: withholding, local tax, the first three state
    // estimates (the fourth is due in January), and anything else entered.
    stateIncomeTax: ded.stateIncomeTax ?? n_(w2.stateWithheld) + n_(w2.localTax) + n_(ded.stateTaxOther)
      + (Array.isArray(pay.estimatedState) ? pay.estimatedState.slice(0, 3).reduce((s, v) => s + n_(v), 0) : n_(pay.estimatedState)),
  });
  const capped = applyItemizedBenefitCap(schedA.total, agi, filingStatus, taxYear, yearsFromNow, inflationRate);
  const itemizedTotal = capped.allowed;

  // Non-itemizers get a separate cash-charitable deduction alongside the standard.
  const nonItemizerCharitable = taxYear >= CHARITABLE_FLOOR_FIRST_YEAR
    ? Math.min(n_(ded.charitableCash),
               CHARITABLE_NONITEMIZER_LIMIT[filingStatus] ?? CHARITABLE_NONITEMIZER_LIMIT.single)
    : 0;
  const standardTotal = standardDeduction + nonItemizerCharitable;

  const mode = ded.mode && ded.mode !== 'auto'
    ? ded.mode
    : (itemizedTotal > standardTotal ? 'itemized' : 'standard');
  const deductionTaken = mode === 'itemized' ? itemizedTotal : standardTotal;

  if (mode === 'standard' && itemizedTotal > standardTotal) {
    diagnostics.push({ severity: 'warning', code: 'itemizing-would-win',
      message: `Itemizing would deduct $${Math.round(itemizedTotal - standardTotal).toLocaleString()} more than the standard deduction.` });
  } else if (mode === 'auto' || !ded.mode) {
    if (itemizedTotal > standardTotal) {
      diagnostics.push({ severity: 'info', code: 'itemized-now-better',
        message: `Itemizing beats the standard deduction by $${Math.round(itemizedTotal - standardTotal).toLocaleString()} — largely the higher SALT cap.` });
    }
  }

  const shortBy = standardTotal - itemizedTotal;
  if (mode === 'standard' && shortBy > 0 && shortBy < 3000 && !n_(ded.stateTaxOther) && state !== 'None') {
    diagnostics.push({ severity: 'info', code: 'itemizing-close',
      message: `Itemizing falls $${Math.ceil(shortBy).toLocaleString()} short of the standard deduction. If you paid state tax this year with last year's return, enter it under Other state tax paid: it counts.` });
  }

  // ── Step 7: §199A ─────────────────────────────────────────────────────────
  const taxableBeforeQBI = Math.max(0, agi - deductionTaken - additionalDeductions);
  const netCapitalGain = schedD.preferentialGain + qualifiedDividends;
  const qbi = qbiDeduction({
    businesses: qbiBusinesses, reitDividends: inc.reitDividends, taxableIncomeBeforeQBI: taxableBeforeQBI,
    netCapitalGain, filingStatus, taxYear, yearsFromNow, inflationRate,
  });

  const taxableIncome = Math.max(0, taxableBeforeQBI - qbi.deduction);

  // ── Step 8: line 16, via the qualified-dividends worksheet ────────────────
  // Preferential income is taxed on its own schedule; only what is left runs the
  // ordinary brackets. Capping the preferential slice at taxable income matters
  // when deductions exceed ordinary income and eat into the gains.
  const preferential = Math.min(netCapitalGain, taxableIncome);
  const ordinaryTaxable = Math.max(0, taxableIncome - preferential);
  const ordinaryTax = federalTaxOnTaxableIncome(ordinaryTaxable, filingStatus, yearsFromNow, inflationRate);
  const preferentialTax = calculateCapitalGainsTax(preferential, taxableIncome, filingStatus, yearsFromNow, inflationRate);
  const tax = ordinaryTax + preferentialTax;
  const amt = alternativeMinimumTax({
    taxableIncome, addBack: mode === 'itemized' ? schedA.saltDeductible : standardDeduction,
    preferential, preferentialTax, regularTax: tax, filingStatus, taxYear, inflationRate,
  });
  const familyCredit = dependentCredit(cred.childrenUnder17, cred.otherDependents, agi, filingStatus);
  const otherCredits = n_(cred.foreignTax) + n_(cred.other);
  const creditsUsed = Math.min(tax + amt, familyCredit + otherCredits);
  const taxAfterCredits = tax + amt - creditsUsed;
  if (n_(cred.foreignTax) > (filingStatus === 'married_joint' ? 600 : 300)) {
    diagnostics.push({ severity: 'info', code: 'foreign-tax-form',
      message: 'Foreign tax this large needs Form 1116, which can limit the credit. It is counted in full here.' });
  }

  // ── Step 9: Schedule 2 ────────────────────────────────────────────────────
  // NIIT base: portfolio income plus PASSIVE trade-or-business income. That last
  // term is why a passive K-1 is expensive — §1411(c)(1)(A)(ii) reaches it while
  // an actively-managed interest escapes.
  const passiveForNIIT = Math.max(0, pal.netPassiveToAGI);
  const netInvestmentIncome = taxableInterest + ordinaryDividends
                            // Form 8960 line 5a takes a capital loss as far as line 7 does.
                            + schedD.reportedOnLine7 + passiveForNIIT + Math.max(0, k1Royalties);
  const niit = calculateNIIT(Math.max(0, netInvestmentIncome), agi, filingStatus);

  const addlMedicareThreshold = FICA_ADDITIONAL_MEDICARE_THRESHOLD[filingStatus]
                             ?? FICA_ADDITIONAL_MEDICARE_THRESHOLD.married_joint;
  const medicareWages = n_(w2.medicareWages) || wages;
  const additionalMedicare = Math.max(0, medicareWages + scheduleSE.netEarnings - addlMedicareThreshold)
                           * FICA_ADDITIONAL_MEDICARE_RATE;
  const otherTaxes = scheduleSE.total + niit + additionalMedicare;

  const totalTax = taxAfterCredits + otherTaxes;

  // ── Step 10: payments, refund or balance due ──────────────────────────────
  // Form 8959 Part V: the extra 0.9% an employer took is credited here, against
  // the additional Medicare tax above. Social Security tax over the yearly limit,
  // which two employers can withhold between them, comes back the same way.
  const medicareExtraWithheld = n_(w2.additionalMedicareWithheld);
  const excessSocialSecurity = n_(w2.excessSocialSecurity);
  const federalWithheld = n_(w2.federalWithheld) + n_(inc.federalWithheld) + medicareExtraWithheld;
  const estimatedFederal = Array.isArray(pay.estimatedFederal)
    ? pay.estimatedFederal.reduce((s, v) => s + n_(v), 0) : n_(pay.estimatedFederal);
  const totalPayments = federalWithheld + estimatedFederal + excessSocialSecurity;
  const balance = totalTax - totalPayments;

  // ── Step 11: state ────────────────────────────────────────────────────────
  // Ages are passed through because several states key a retirement-income
  // exclusion off them (see STATE_TAX_CONFIG.retirement); defaulting them to 0
  // would silently deny those exclusions to a household old enough to have them.
  // A 401(k) distribution shares line 5b with pensions, but states that exempt
  // employer pensions still tax it.
  const planDistributions = Math.min(pensions, n_(inc.planDistributions));
  const stateBase = agi - n_(inc.usBondInterest) + n_(w2.stateWageDifference);
  const alabama = state === 'Alabama' ? computeAlabamaForm40({
    // Alabama has no educator or student loan deduction, and takes each year's
    // whole gain or loss, with nothing carried in and no $3,000 limit.
    base: stateBase + scheduleSE.deductibleHalf + n_(adj.studentLoanInterest) + n_(adj.educator) - taxableSS - (pensions - planDistributions)
      + (n_(inc.shortTermGain) + k1STCG + n_(inc.longTermGain) + k1LTCG + section731Gain - schedD.reportedOnLine7)
      - Math.min(Math.max(0, n_(adj.stateCollegeSavings)), filingStatus === 'married_joint' ? 10000 : 5000),
    retirement: iraDistributions + planDistributions, ages: [ageOf(0), ageOf(1)],
    wages: wages + n_(w2.stateWageDifference), interestAndDividends: taxableInterest + ordinaryDividends - n_(inc.usBondInterest),
    ded, w2, federalTax: taxAfterCredits, niit,
    dependents: n_(cred.childrenUnder17) + n_(cred.otherDependents), filingStatus,
  }) : null;
  const stateTax = alabama ? alabama.tax : calculateStateTax(
    stateBase, state, filingStatus, yearsFromNow, inflationRate, taxableSS, pensions - planDistributions,
    { totalSS: ssBenefits, primaryAge: ageOf(0), spouseAge: ageOf(1), federalTaxPaid: taxAfterCredits,
      qualifiedRetirementWithdrawals: iraDistributions + planDistributions });
  const stateWithheld = n_(w2.stateWithheld) + n_(inc.stateWithheld);
  const estimatedState = Array.isArray(pay.estimatedState)
    ? pay.estimatedState.reduce((s, v) => s + n_(v), 0) : n_(pay.estimatedState);

  // ── Step 12: §6654 ────────────────────────────────────────────────────────
  const safeHarbor = safeHarborRequirement({
    currentTotalTax: totalTax, priorTotalTax: prior.totalTax, priorAGI: prior.agi,
    filingStatus, paymentsToDate: totalPayments, balanceDue: balance,
  });
  if (!safeHarbor.satisfied) {
    diagnostics.push({ severity: 'warning', code: 'safe-harbor-shortfall',
      message: `Payments are $${Math.round(safeHarbor.shortfall).toLocaleString()} short of the §6654 safe harbor (${safeHarbor.basis}).` });
  }

  // Proximity warnings — the cliffs a December decision can still avoid.
  const niitThreshold = filingStatus === 'married_joint' ? 250000
    : filingStatus === 'married_separate' ? 125000 : 200000;
  if (agi > niitThreshold && netInvestmentIncome > 0) {
    diagnostics.push({ severity: 'info', code: 'niit-applies',
      message: `AGI is $${Math.round(agi - niitThreshold).toLocaleString()} over the $${niitThreshold.toLocaleString()} NIIT threshold; reducing AGI below it saves 3.8% on investment income.` });
  }
  const saltSched = saltCapSchedule(taxYear, filingStatus);
  if (Number.isFinite(saltSched.phaseoutStart) && agi > saltSched.phaseoutStart
      && schedA.saltPaid > saltCapFor(taxYear, filingStatus, agi)) {
    diagnostics.push({ severity: 'info', code: 'salt-phaseout',
      message: 'AGI is inside the SALT phaseout band, where each extra dollar also costs 30 cents of SALT deduction.' });
  }

  const L = (label, amount, extra) => ({ label, amount: Math.round(amount * 100) / 100, ...(extra || {}) });

  return {
    taxYear, filingStatus, state,
    lines: {
      '1a': L('Wages, salaries, tips', wages),
      '2a': L('Tax-exempt interest', taxExemptInterest),
      '2b': L('Taxable interest', taxableInterest),
      '3a': L('Qualified dividends', qualifiedDividends),
      '3b': L('Ordinary dividends', ordinaryDividends),
      '4b': L('IRA distributions — taxable amount', iraDistributions),
      '5b': L('Pensions and annuities — taxable amount', pensions),
      '6a': L('Social security benefits', ssBenefits),
      '6b': L('Social security — taxable amount', taxableSS),
      '7':  L('Capital gain or (loss)', schedD.reportedOnLine7),
      '8':  L('Additional income from Schedule 1', scheduleOneIncome),
      '9':  L('Total income', totalIncome),
      '10': L('Adjustments to income (Schedule 1, Part II)', adjustments),
      '11': L('Adjusted gross income', agi),
      '12': L(mode === 'itemized' ? 'Itemized deductions' : 'Standard deduction',
              deductionTaken, { which: mode }),
      '13': L('Qualified business income deduction (§199A)', qbi.deduction),
      'S1A': L('Additional deductions (Schedule 1-A)', additionalDeductions),
      '14': L('Total deductions', deductionTaken + additionalDeductions + qbi.deduction),
      '15': L('Taxable income', taxableIncome),
      '16': L('Tax', tax),
      '17': L('Alternative minimum tax (Schedule 2, Part I)', amt),
      '19': L('Child tax credit and credit for other dependents', Math.min(familyCredit, creditsUsed)),
      '20': L('Other credits (Schedule 3)', creditsUsed - Math.min(familyCredit, creditsUsed)),
      '22': L('Tax after credits', taxAfterCredits),
      '23': L('Other taxes (Schedule 2)', otherTaxes),
      '24': L('Total tax', totalTax),
      '25': L('Federal income tax withheld', federalWithheld),
      '26': L('Estimated tax payments', estimatedFederal),
      '31': L('Excess Social Security tax withheld (Schedule 3)', excessSocialSecurity),
      '33': L('Total payments', totalPayments),
      '34': L('Refund', Math.max(0, -balance)),
      '37': L('Amount you owe', Math.max(0, balance)),
    },
    schedules: {
      A: { ...schedA, benefitCapReduction: capped.reduction, allowedAfterCap: itemizedTotal,
           standardAlternative: standardTotal, wouldItemize: itemizedTotal > standardTotal },
      D: schedD,
      E: { netToAGI: scheduleENet, passive: pal },
      SE: scheduleSE,
      one: { additionalIncome: scheduleOneIncome, adjustments },
      two: { selfEmploymentTax: scheduleSE.total, niit, additionalMedicare, alternativeMinimum: amt },
      oneA: { ...oneA, senior, total: additionalDeductions },
      withholding: { wages: n_(w2.federalWithheld), forms: n_(inc.federalWithheld), additionalMedicare: medicareExtraWithheld },
    },
    qbi,
    k1s: k1Detail,
    passive: pal,
    state: {
      taxableIncomeApprox: agi, tax: stateTax,
      withheld: stateWithheld, estimated: estimatedState,
      balance: stateTax - stateWithheld - estimatedState,
      form: alabama,
    },
    fica: {
      socialSecurityWithheld: n_(w2.socialSecurityWithheld),
      medicareWithheld: n_(w2.medicareWithheld),
      additionalMedicare,
    },
    netInvestmentIncome,
    safeHarbor,
    diagnostics,
    // Cash actually received from the K-1s against the tax their income creates.
    // A partner is taxed on the distributive share whether or not cash came out.
    phantomIncome: k1Detail.reduce((s, k) => s + (k.taxableShare - k.cashDistributed), 0),
  };
};

// Marginal cost of one more dollar of ordinary income, measured rather than
// looked up — it runs the whole return twice and differences the result, so it
// picks up NIIT, the SALT phaseout, the senior-deduction phaseout, the QBI
// phase-in and the SS torpedo, none of which appear in a bracket table.
//
// `mutate(situation, delta)` places the extra income; the default adds wages.
const marginalRateOn = (situation, probe = 1000, mutate = null) => {
  const place = mutate || ((s, d) => ({ ...s, w2: { ...(s.w2 || {}), wages: n_((s.w2 || {}).wages) + d } }));
  const base = computeTaxReturn(situation);
  const bumped = computeTaxReturn(place(situation, probe));
  const fed = bumped.lines['24'].amount - base.lines['24'].amount;
  const st = bumped.state.tax - base.state.tax;
  return {
    probe,
    federal: fed / probe,
    state: st / probe,
    combined: (fed + st) / probe,
    federalDollars: fed,
    stateDollars: st,
    niitDelta: bumped.schedules.two.niit - base.schedules.two.niit,
    qbiDelta: bumped.qbi.deduction - base.qbi.deduction,
    deductionDelta: bumped.lines['12'].amount - base.lines['12'].amount,
  };
};


// ============================================================================
// YEAR-TO-DATE PAYROLL → PROJECTED W-2
// ============================================================================
// The whole point of a current-year model is that part of the year already
// happened. A paystub is the ideal input for this because it carries YTD totals
// in its own columns — one recent stub per employer pins everything earned,
// deferred and withheld so far, and only the remainder has to be projected.
//
// The distinction this exists to preserve is Box 1 versus Box 3/5:
//
//   Box 1  (federal taxable wages) = gross − traditional deferrals
//                                          − §125 health − cafeteria-plan HSA
//   Box 3/5 (Social Security and Medicare wages)
//                                  = gross − §125 health − cafeteria-plan HSA
//
// Traditional 401(k) deferrals reduce Box 1 and NOT Box 3/5. That asymmetry IS
// the traditional-versus-Roth question: deferring saves income tax at the
// margin and saves no FICA at all, so the comparison is against the future
// income-tax rate alone. A model that carries a single "salary" number cannot
// express it, which is why the projection engine cannot answer the question.

const PAY_PERIODS_PER_YEAR = { weekly: 52, biweekly: 26, semimonthly: 24, monthly: 12 };

// Pay periods already elapsed as of a date. Derived from the calendar rather
// than from the YTD dollars, so it stays right when pay varies between periods
// (bonus, commission, an unpaid week) — dividing YTD gross by a per-period
// figure would silently mis-count the year in exactly those cases.
//
// THIS IS AN ESTIMATE, AND FOR BIWEEKLY IT CANNOT BE ANYTHING ELSE. A biweekly
// schedule depends on which day the first check of the year landed, which no
// amount of arithmetic on the paystub date can recover. On 7 August 2026 the
// true count is 15 or 16 depending on whether the year opened on 2 January or
// 15 January; this returns 16. Being off by one is not a rounding nicety — it
// compounds, because perPeriodGross is YTD gross divided by this number, so an
// over-count deflates the per-check figure AND shortens the remaining run,
// pushing the projection the same way twice.
//
// So the count is an OVERRIDE first and an estimate second: callers pass
// remainder.payPeriodsElapsed and this is only the default they see before they
// correct it. Same for periodsPerYear — 26 x 14 days is 364, so a biweekly year
// pays 27 checks roughly every eleventh year, and weekly pays 53.
const payPeriodsElapsed = (asOfDate, payFrequency = 'biweekly', taxYear = BASE_TAX_YEAR,
                           periodsPerYear = null) => {
  const per = (Number.isFinite(periodsPerYear) && periodsPerYear > 0)
    ? periodsPerYear
    : (PAY_PERIODS_PER_YEAR[payFrequency] || PAY_PERIODS_PER_YEAR.biweekly);
  if (!asOfDate) return 0;
  const d = asOfDate instanceof Date ? asOfDate : new Date(asOfDate);
  if (isNaN(d.getTime())) return 0;
  const start = new Date(Date.UTC(taxYear, 0, 1));
  const end = new Date(Date.UTC(taxYear + 1, 0, 1));
  const frac = Math.min(1, Math.max(0, (d.getTime() - start.getTime()) / (end.getTime() - start.getTime())));
  return Math.min(per, Math.round(per * frac));
};

// The exact count, once the date is known to be a PAYDAY rather than any day.
// Weekly and biweekly paydays repeat every 7 or 14 days, so stepping back to
// January and on to December counts the checks on both sides, 27-check years
// included. Null when the date is not in this tax year.
const payScheduleFrom = (payDate, payFrequency = 'biweekly', taxYear = BASE_TAX_YEAR) => {
  const d = new Date(payDate || NaN);
  if (isNaN(d.getTime()) || d.getUTCFullYear() !== taxYear) return null;
  const month = d.getUTCMonth(), day = d.getUTCDate();
  if (payFrequency === 'monthly') return { elapsed: month + 1, remaining: 11 - month };
  if (payFrequency === 'semimonthly') {
    const elapsed = month * 2 + (day > 15 ? 2 : 1);
    return { elapsed, remaining: 24 - elapsed };
  }
  const step = (payFrequency === 'weekly' ? 7 : 14) * 86400000;
  return {
    elapsed: Math.floor((d.getTime() - Date.UTC(taxYear, 0, 1)) / step) + 1,
    remaining: Math.floor((Date.UTC(taxYear, 11, 31) - d.getTime()) / step),
  };
};

// ── READING A PAYSTUB ────────────────────────────────────────────────────────
// Turns the text of a pay statement into the year-to-date figures the Current
// Year tab asks for. Input is positioned text — [{ str, x, y, w }] per page, y
// growing downwards — so it does not care which PDF reader supplied it.
//
// Pay statements come in two shapes and most mix them: tables with a
// year-to-date COLUMN (a row per earning or deduction), and a summary whose
// year-to-date is a ROW under headings like Gross and Fed Tax. Both are read.
// Nothing here is trusted silently: the result says which lines each figure
// came from, and compares the wages with the Medicare tax actually withheld.
const PAYSTUB_YTD = /\b(y\.?-?t\.?-?d|year[- ]?to[- ]?date)\b/i;
const paystubText = (t) => String(t || '')
  .replace(/[\u00ad\u2010-\u2015\u2212]/g, '-').replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim();
const paystubNumber = (t) => {
  const c = paystubText(t).replace(/[$\s*]/g, '');
  const m = c.match(/^(\(|-)?\$?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{2})(\)|-|cr)?$/i);
  if (!m) return null;
  const v = parseFloat(m[2].replace(/,/g, '') + m[3]);
  return (m[1] || m[4]) ? -v : v;
};
const paystubDate = (t) => {
  const c = paystubText(t);
  let m = c.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})\b/), y, mo, d;
  if (m) { mo = +m[1]; d = +m[2]; y = +m[3]; if (y < 100) y += 2000; }
  else if ((m = c.match(/\b(\d{4})-(\d{2})-(\d{2})\b/))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = c.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? (\d{1,2}),? (\d{4})\b/i))) {
    mo = 'janfebmaraprmayjunjulaugsepoctnovdec'.indexOf(m[1].toLowerCase()) / 3 + 1; d = +m[2]; y = +m[3];
  } else return null;
  if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && y > 1990 && y < 2100)) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
};

// Positioned text → lines of cells. Words closer than about a character apart
// belong to one cell; a wider gap starts the next column.
const paystubLines = (pages = [], alsoNumber = null) => pages.flatMap((items, page) => {
  // A run of text can hold a label and its amounts together. Money is always a
  // cell of its own, placed by its share of the run's width.
  const words = items.flatMap(i => {
    const ch = (i.w || 0) / Math.max(1, i.str.length), parts = [];
    const re = /[-(\u00ad\u2010-\u2015\u2212]?\$? ?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}(?:\)|-)?(?=\s|$)/g;
    let at = 0, m;
    const push = (from, to) => { if (to > from) parts.push({ text: paystubText(i.str.slice(from, to)), x: i.x + from * ch, x2: i.x + to * ch, y: i.y }); };
    while ((m = re.exec(i.str))) {
      if (m.index > 0 && !/\s/.test(i.str[m.index - 1]) && !/\.\.$/.test(i.str.slice(0, m.index))) continue;
      push(at, m.index); push(m.index, m.index + m[0].length); at = m.index + m[0].length;
    }
    push(at, i.str.length);
    return parts;
  }).filter(i => i.text).sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  words.forEach(w => {
    const line = lines[lines.length - 1];
    if (line && Math.abs(line.y - w.y) <= 3) line.words.push(w); else lines.push({ page, y: w.y, words: [w] });
  });
  return lines.map(({ y, words: ws }) => {
    const cells = [];
    ws.sort((a, b) => a.x - b.x).forEach(w => {
      const c = cells[cells.length - 1];
      const ch = Math.max(2, (w.x2 - w.x) / w.text.length);
      const isNumber = (t) => paystubNumber(t) !== null || (alsoNumber ? alsoNumber(t) : false);
      if (c && w.x - c.x2 < ch * 1.3 && !isNumber(c.text) && (!isNumber(w.text) || /^[-($]+$/.test(c.text))) {
        c.text += (w.x - c.x2 > ch * 0.2 ? ' ' : '') + w.text; c.x2 = Math.max(c.x2, w.x2);
      } else cells.push({ text: w.text, x: w.x, x2: w.x2 });
    });
    return { page, y, cells };
  });
});

// What one labelled line of a stub is. Order matters: a Roth 401(k) is also a
// 401(k), and an employer's HSA money is not the employee's deduction.
const classifyPaystubLine = (label, section) => {
  const t = label.toLowerCase().trim();
  if (/loan|garnish/.test(t)) return null;
  if (section === 'employer' || /\bmatch|employer|\ber\b|company (paid|contrib)/.test(t)) {
    return /match|401|403|457|retire|pension|esop|profit/.test(t) ? 'employerMatch' : null;
  }
  if (/taxable (wages|gross|earn|income)|\bwages$/.test(t)) return null;
  if (/^(total )?gross\b|^total (earnings|pay)$/.test(t)) return 'grossPay';
  // Taxed but not paid in cash. Some stubs print it outside gross pay.
  if (/fringe|imputed|taxable benefit/.test(t)) return 'fringe';
  if (section === 'earnings') return null;
  if (/after.?tax|post.?tax/.test(t) && !/roth/.test(t)) return null;
  if (/roth/.test(t)) return 'roth401k';
  if (/\b(401|403|457)\b ?\(?[abk]?\)?|401k|403b|457b|\btsp\b|\brsa-?1\b|deferred comp/.test(t)) return 'preTax401kTraditional';
  if (/\bhsa\b|health sav/.test(t)) return 'hsa';
  if (/medicare|\bmed(i)?( tax| ee|\/ee)|fica.?m/.test(t)) return 'medicareWithheld';
  if (/soc(ial)?\.? ?sec|^social$|oasdi|\bfica\b/.test(t)) return 'ssWithheld';
  if (/^(fed|federal|us)\b.*(ta?x?\b|with|w\/?h|income)|^fed(eral)?$|^fit\b|\bfitw?\b/.test(t)) return 'fedWithheld';
  if (/unemploy|\bsui\b|\bsdi\b|disab|family leave|local|city|county/.test(t)) return null;
  if (/\bstate\b.*(tax|with|w\/?h|income)|^sit\b|^[a-z]{2} (state|income|with|tax|w\/?h)/.test(t)) return 'stateWithheld';
  // A required pension contribution: out of income-tax wages, still in Medicare's.
  if (/\bretire(ment)?\b|pension|\b(trs|ers|pers|strs|tcrs)\b/.test(t)) return 'otherPreTax';
  if (/medical|peehip|dental|vision|health|\bfsa\b|flex.?spend|dependent care|section 125|cafeteria/.test(t)) return 'section125Health';
  return null;
};

const parsePaystub = (pages) => {
  const lines = paystubLines(pages);
  const isNum = (c) => paystubNumber(c.text) !== null;
  const mid = (c) => (c.x + c.x2) / 2;
  const sectionOf = (t) => /^(employer|company)|^contributions?\b|employer paid/i.test(t) ? 'employer'
    : /^(earnings|hours and earnings|pay type|gross pay detail)/i.test(t) ? 'earnings'
    : /tax/i.test(t) ? 'taxes'
    : /deduction|benefit/i.test(t) ? 'deductions' : null;

  const rows = [], summary = {};
  let table = null;     // the year-to-date columns now in force
  let lastRow = null;
  let headings = null;  // the last line of plain headings, for the summary shape
  lines.forEach(line => {
    const words = line.cells.filter(c => !isNum(c)), nums = line.cells.filter(isNum);
    const ytdCells = words.filter(c => PAYSTUB_YTD.test(c.text));

    // Shape two: "Year-to-Date   214,000.00   33,000.00 …" under headings.
    if (nums.length >= 2 && words.length >= 1 && PAYSTUB_YTD.test(words[0].text) && headings) {
      nums.forEach(n => {
        const h = headings.reduce((b, c) => (!b || Math.abs(mid(c) - mid(n)) < Math.abs(mid(b) - mid(n)) ? c : b), null);
        const kind = h && classifyPaystubLine(h.text, null);
        if (kind && summary[kind] === undefined) summary[kind] = { value: Math.abs(paystubNumber(n.text)), from: h.text };
      });
      lastRow = null;
      return;
    }
    if (nums.length >= 2 && words.length === 1 && /^(current|this period)/i.test(words[0].text) && headings) {
      const g = headings.find(h => classifyPaystubLine(h.text, null) === 'grossPay');
      if (g) summary.currentGross = Math.abs(paystubNumber(nums.reduce((b, c) => (Math.abs(mid(c) - mid(g)) < Math.abs(mid(b) - mid(g)) ? c : b)).text));
      return;
    }
    // A heading line: one table per year-to-date column, so earnings on the left
    // and deductions on the right of the same line stay apart.
    if (table) table = table.map(t => (line.cells.some(c => /balance|routing|\btaken\b/i.test(c.text) && mid(c) > t.from && mid(c) <= t.to + 20)
      ? { ...t, closed: true } : t));   // leave balances and bank details follow
    if (ytdCells.length && !nums.length) {
      let from = -Infinity;
      table = ytdCells.map(y => {
        const own = words.filter(c => c.x2 > from && c.x <= y.x);
        const t = { from, to: y.x2, ytd: y, section: own.map(c => sectionOf(c.text)).find(Boolean) || null };
        from = y.x2;
        return t;
      });
      headings = words; lastRow = null;
      return;
    }
    if (!nums.length) {
      // The rest of a label that wrapped onto its own line…
      if (lastRow && words.length === 1 && lastRow.page === line.page && line.y - lastRow.y < 16
          && Math.abs(words[0].x - lastRow.x) < 12 && !sectionOf(words[0].text)) {
        lastRow.label += ' ' + words[0].text; lastRow.y = line.y;
        return;
      }
      // …or a section title inside a table ("Taxes", "Pre-Tax Deductions").
      if (table && words.length <= table.length) words.forEach(w => {
        const t = table.find(q => mid(w) > q.from && mid(w) <= q.to + 20), sec = sectionOf(w.text);
        if (t && sec) t.section = sec;
      });
      if (words.length >= 2) headings = words;
      lastRow = null;
      return;
    }
    if (!table) { lastRow = null; return; }
    lastRow = null;
    table.filter(t => !t.closed).forEach(t => {
      const own = line.cells.filter(c => mid(c) > t.from && mid(c) <= t.to + 20);
      const label = own.filter(c => !isNum(c)).map(c => c.text).join(' ')
        .replace(/^\d{1,4} +(?=[a-z]{2})/i, '');   // a payroll code in front
      const tol = Math.max(24, (t.ytd.x2 - t.ytd.x) * 0.75);
      const value = own.filter(isNum).filter(c => Math.abs(c.x2 - t.ytd.x2) <= tol || Math.abs(mid(c) - mid(t.ytd)) <= tol)
        .sort((a, b) => Math.abs(mid(a) - mid(t.ytd)) - Math.abs(mid(b) - mid(t.ytd)))[0];
      if (!label || !value) return;
      const before = own.filter(c => isNum(c) && c.x2 <= value.x).pop();
      const row = { label, value: paystubNumber(value.text), current: before ? paystubNumber(before.text) : null, section: t.section, page: line.page, y: line.y, x: own[0].x };
      rows.push(row);
      if (table.length === 1) lastRow = row;
    });
  });

  // Some stubs print every deduction as a negative. Then the sign says nothing.
  const deductionRows = rows.filter(r => r.section !== 'earnings' && r.value !== 0);
  const allNegative = deductionRows.length > 1 && deductionRows.filter(r => r.value < 0).length > deductionRows.length / 2;
  const sources = {}, found = {}, notes = [], unused = [];
  let optOut = 0, fringe = 0, currentGross = summary.currentGross || 0;
  delete summary.currentGross;
  let seenGross = false;
  rows.forEach(r => {
    const kind = classifyPaystubLine(r.label, r.section);
    const tax = /Withheld$/.test(kind || '');
    const v = r.section === 'earnings' ? r.value : tax ? Math.abs(r.value) : allNegative ? -r.value : r.value;
    if (!kind) {
      if (v && !/net pay|\bach\b|direct dep|^[A-Z]{2}$/i.test(r.label) && r.section !== 'earnings' && r.section !== 'employer' && r.section !== null) unused.push({ label: r.label, value: v });
      return;
    }
    if (kind === 'fringe') { if (r.section !== 'earnings' || seenGross) { fringe += v; (sources.fringe = sources.fringe || []).push(r.label); } return; }
    if (kind === 'grossPay') { seenGross = true; currentGross = currentGross || r.current || 0; }
    if (summary[kind]) return;
    // Cash for declining the employer's medical plan is printed as a negative
    // deduction. It is pay, and it is taxed.
    if (kind === 'section125Health' && v < 0) { optOut += -v; (sources.optOut = sources.optOut || []).push(r.label); return; }
    if (kind === 'grossPay' && found.grossPay !== undefined) { found.grossPay = Math.max(found.grossPay, v); return; }
    found[kind] = (found[kind] || 0) + v;
    if (v) (sources[kind] = sources[kind] || []).push(r.label);
  });
  Object.keys(summary).forEach(k => { found[k] = summary[k].value; sources[k] = [summary[k].from]; });
  if (found.grossPay === undefined) {
    const earned = rows.filter(r => r.section === 'earnings' && !/^total/i.test(r.label));
    if (earned.length) { currentGross = earned.reduce((t, r) => t + (r.current || 0), 0); found.grossPay = earned.reduce((t, r) => t + r.value, 0); sources.grossPay = ['the earnings lines, added up']; }
  }
  if (optOut > 0 && found.grossPay !== undefined) {
    found.grossPay += optOut;
    sources.grossPay = [...(sources.grossPay || []), sources.optOut[0]];
    notes.push({ kind: 'optOut', amount: optOut, label: sources.optOut.join(', ') });
  }

  // Whether that benefit is already inside gross pay is not printed anywhere, but
  // the Medicare withheld settles it.
  if (fringe > 0 && found.grossPay !== undefined) {
    const miss = (gross) => { const c = paystubMedicareCheck({ ...found, grossPay: gross }); return c ? Math.abs(c.expected - c.withheld) : 0; };
    if (miss(found.grossPay + fringe) < miss(found.grossPay)) {
      found.grossPay += fringe;
      sources.grossPay = [...(sources.grossPay || []), sources.fringe[0]];
      notes.push({ kind: 'fringe', amount: fringe, label: sources.fringe.join(', ') });
    }
  }

  // Dates, frequency, employer.
  let payDate = null;
  const periodDates = [];
  let frequency = null;
  lines.forEach((line, i) => {
    line.cells.forEach((c, j) => {
      if (!payDate && /\b(pay|check|cheque|payment|advice|deposit)( ?day| date|date)\b/i.test(c.text) && !/period/i.test(c.text)) {
        payDate = paystubDate(c.text) || line.cells.slice(j + 1).map(x => paystubDate(x.text)).find(Boolean) || null;
        if (!payDate) {
          const below = lines.slice(i + 1, i + 4).flatMap(l => (l.page === line.page ? l.cells : []))
            .filter(x => paystubDate(x.text) && x.x < c.x2 + 20 && x.x2 > c.x - 20);
          if (below[0]) payDate = paystubDate(below[0].text);
        }
      }
      if (!frequency) {
        if (/\bbi-? ?weekly\b/i.test(c.text)) frequency = 'biweekly';
        else if (/\bsemi-? ?monthly\b|twice (a|per) month/i.test(c.text)) frequency = 'semimonthly';
        else if (/^(pay frequency:? ?)?weekly$/i.test(c.text)) frequency = 'weekly';
        else if (/^(pay frequency:? ?)?monthly$/i.test(c.text)) frequency = 'monthly';
      }
    });
    if (/period/i.test(line.cells.map(c => c.text).join(' ')) && periodDates.length < 2) {
      const near = lines.slice(i, i + 4).filter(l => l.page === line.page)
        .flatMap(l => l.cells.flatMap(c => c.text.match(/\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/g) || []).map(paystubDate).filter(Boolean));
      const uniq = [...new Set(near)].filter(d => d !== payDate).sort();
      if (uniq.length >= 2) periodDates.splice(0, 2, uniq[0], uniq[1]);
    }
  });
  if (!frequency && periodDates.length === 2) {
    const days = Math.round((new Date(periodDates[1]) - new Date(periodDates[0])) / 86400000) + 1;
    frequency = days <= 8 ? 'weekly' : days === 14 ? 'biweekly' : days >= 13 && days <= 16 ? 'semimonthly' : days >= 28 && days <= 31 ? 'monthly' : null;
  }
  // Failing both, how many of this check fit in the year so far.
  let frequencyInferred = false;
  if (!frequency && payDate && currentGross > 0 && found.grossPay > 0) {
    const best = Object.keys(PAY_PERIODS_PER_YEAR).map(f => ({ f,
      off: Math.abs(Math.log(found.grossPay / currentGross / payScheduleFrom(payDate, f, Number(payDate.slice(0, 4))).elapsed)) }))
      .sort((a, b) => a.off - b.off)[0];
    if (best.off < 0.25) { frequency = best.f; frequencyInferred = true; }
  }
  const employerCell = lines.flatMap(l => l.cells).find(c =>
    /\b(inc|llc|l\.l\.c|corp|corporation|co|company|ltd|llp|university|college|academy|hospital|clinic|county|schools?|district)\b\.?$/i.test(c.text)
    && c.text.length < 60 && !/\d{3}/.test(c.text));

  const ytd = {};
  ['grossPay', 'fedWithheld', 'stateWithheld', 'ssWithheld', 'medicareWithheld', 'preTax401kTraditional', 'roth401k',
    'employerMatch', 'hsa', 'section125Health', 'otherPreTax'].forEach(k => { ytd[k] = Math.round(Math.max(0, found[k] || 0) * 100) / 100; });
  return {
    ok: ytd.grossPay > 0, ytd, sources, notes, unused, payDate, payFrequency: frequency, frequencyInferred,
    employer: employerCell ? employerCell.text : '', medicareCheck: paystubMedicareCheck(ytd),
  };
};

// The stub checks itself. Medicare is 1.45% of wages after pre-tax benefits,
// plus 0.9% once the employer has paid $200,000, whatever the filing status. If
// the figures read off the stub reproduce the Medicare it withheld, the right
// lines were counted; if not, one was missed or misread.
const paystubMedicareCheck = (ytd) => {
  if (!(ytd.medicareWithheld > 0) || !(ytd.grossPay > 0)) return null;
  const wages = Math.max(0, ytd.grossPay - n_(ytd.section125Health) - n_(ytd.hsa));
  const expected = wages * FICA_MEDICARE_RATE + Math.max(0, wages - 200000) * FICA_ADDITIONAL_MEDICARE_RATE;
  return { expected, withheld: ytd.medicareWithheld, wages,
    agrees: Math.abs(expected - ytd.medicareWithheld) <= Math.max(2, expected * 0.005) };
};

// Put what a stub says onto an employer's row. The count of checks, the average
// and anything carried over from last year give way to the stub; a chosen
// deferral rate for the rest of the year stays.
const withPaystub = (row, { ytd, payDate, payFrequency, employer }) => {
  const keep = row.carriedFrom ? {} : row.remainder || {};
  const { carriedFrom, ...rest } = row;
  return {
    ...rest,
    employerLabel: row.employerLabel || employer || '',
    asOfDate: payDate, asOfIsPayDate: true, payFrequency: payFrequency || row.payFrequency || 'biweekly',
    ytd: { ...(row.ytd || {}), ...ytd },
    remainder: ['deferralPercent', 'rothDeferralPercent'].reduce((o, k) => (Number.isFinite(keep[k]) ? { ...o, [k]: keep[k] } : o), {}),
  };
};

// ── READING A TAX FORM ───────────────────────────────────────────────────────
// W-2s, K-1s, 1099s and 1098s, from the same positioned text as a paystub. Every
// payroll and brokerage prints them differently, but the IRS fixes the words in
// each box, so each number is matched to the label it sits beside or beneath.
// `find` locates the label; a null key is a box that is recognised only so its
// number is not mistaken for a neighbour's. Nothing is kept until it is checked,
// and no Social Security or account number is ever read out.
const TAX_FORMS = {
  w2: { title: 'W-2', is: /wage and tax statement|\bform w-?2\b|\bw-2\b/i, money: true, issuer: /employer'?s name/i, fields: [
    ['b1', '1 — Wages', /wages, ?tips,? (and )?other/i], ['b2', '2 — Federal tax withheld', /federal income tax with/i],
    ['b3', '3 — Social Security wages', /social security wages/i], ['b4', '4 — Social Security tax', /social security tax with/i],
    ['b5', '5 — Medicare wages', /medicare wages/i], ['b6', '6 — Medicare tax', /medicare tax with/i],
    ['b16', '16 — State wages', /state wages/i], ['b17', '17 — State tax withheld', /state income tax/i], ['b19', '19 — Local tax withheld', /local income tax/i],
    [null, '', /social security tips/i], [null, '', /allocated tips/i], [null, '', /dependent care/i], [null, '', /nonqualified plans/i],
    [null, '', /see instr|^12[a-d]\b/i], [null, '', /^14 ?other|^other$/i], [null, '', /local wages/i], [null, '', /state id/i], [null, '', /verification code|control number/i]] },
  k1p: { title: 'K-1 (partnership)', is: /schedule k-?1[\s\S]*\b1065\b/i, issuer: /partnership'?s name/i, fields: [
    ['b1_ordinaryBusiness', '1 — Ordinary business income', /ordinary business income/i], ['b2_rental', '2 — Net rental real estate', /net rental real estate/i],
    ['b3_otherRental', '3 — Other net rental', /other net rental/i], [null, '', /guaranteed payments for/i], ['b4c_guaranteed', '4c — Guaranteed payments', /total guaranteed/i],
    ['b5_interest', '5 — Interest income', /interest income/i], ['b6a_ordinaryDiv', '6a — Ordinary dividends', /ordinary dividends/i],
    ['b6b_qualifiedDiv', '6b — Qualified dividends', /qualified dividends/i], [null, '', /dividend equivalents/i], ['b7_royalties', '7 — Royalties', /^(7 )?royalties/i],
    ['b8_shortTermGain', '8 — Short-term capital gain', /short-term capital gain/i], ['b9a_longTermGain', '9a — Long-term capital gain', /long-term capital gain/i],
    [null, '', /collectibles/i], [null, '', /unrecaptured/i], ['b10_section1231', '10 — Section 1231 gain', /section 1231/i],
    ['b11_otherIncome', '11 — Other income', /^(11 )?other income/i], ['b12_section179', '12 — Section 179 deduction', /section 179/i],
    ['b13_deductions', '13 — Deductions', /^(13 )?other deductions/i, null], ['b14a_seEarnings', '14a — Self-employment earnings', /self-employment earnings/i, /^A$/],
    [null, '', /^(15 )?credits/i], [null, '', /schedule k-3/i], [null, '', /alternative minimum/i], [null, '', /tax-exempt income/i],
    ['b19_distributions', '19 — Distributions', /^(19 )?distributions/i, /^[AB]$/], [null, '', /^(20 )?other information/i], [null, '', /foreign taxes paid/i]] },
  k1s: { title: 'K-1 (S corporation)', is: /schedule k-?1[\s\S]*\b1120-?s\b/i, issuer: /corporation'?s name/i, fields: [
    ['b1_ordinaryBusiness', '1 — Ordinary business income', /ordinary business income/i], ['b2_rental', '2 — Net rental real estate', /net rental real estate/i],
    ['b3_otherRental', '3 — Other net rental', /other net rental/i], ['b5_interest', '4 — Interest income', /interest income/i],
    ['b6a_ordinaryDiv', '5a — Ordinary dividends', /ordinary dividends/i], ['b6b_qualifiedDiv', '5b — Qualified dividends', /qualified dividends/i],
    ['b7_royalties', '6 — Royalties', /^(6 )?royalties/i], ['b8_shortTermGain', '7 — Short-term capital gain', /short-term capital gain/i],
    ['b9a_longTermGain', '8a — Long-term capital gain', /long-term capital gain/i], [null, '', /collectibles/i], [null, '', /unrecaptured/i],
    ['b10_section1231', '9 — Section 1231 gain', /section 1231/i], ['b11_otherIncome', '10 — Other income', /^(10 )?other income/i],
    ['b12_section179', '11 — Section 179 deduction', /section 179/i], ['b13_deductions', '12 — Deductions', /^(12 )?other deductions/i, null],
    ['b19_distributions', '16D — Distributions', /items affecting/i, /^D$/], [null, '', /^(13 )?credits/i], [null, '', /schedule k-3/i],
    [null, '', /alternative min/i], [null, '', /^(17 )?other informat/i]] },
  '1099int': { title: '1099-INT', is: /1099-?\s?int\b/i, money: true, issuer: /payer'?s name/i, fields: [
    ['interest', '1 — Interest income', /(^|1[ .-]+)interest income/i], ['penalty', '2 — Early withdrawal penalty', /early withdrawal penalty/i],
    ['usBonds', '3 — US savings bond and Treasury interest', /interest on u\.?s\.? /i], ['federalWithheld', '4 — Federal tax withheld', /federal income tax with/i],
    [null, '', /investment expenses/i], ['foreignTax', '6 — Foreign tax paid', /foreign tax paid/i], ['taxExempt', '8 — Tax-exempt interest', /tax-exempt interest/i],
    [null, '', /private activity/i], [null, '', /market discount/i], [null, '', /bond premium/i], ['stateWithheld', '17 — State tax withheld', /state tax with/i]] },
  '1099div': { title: '1099-DIV', is: /1099-?\s?div\b/i, money: true, issuer: /payer'?s name/i, fields: [
    ['ordinary', '1a — Ordinary dividends', /total ordinary dividends/i], ['qualified', '1b — Qualified dividends', /qualified dividends/i],
    ['capitalGain', '2a — Capital gain distributions', /total capital gain/i], [null, '', /unrecap/i], [null, '', /section 1202/i], [null, '', /collectibles/i],
    [null, '', /section 897/i], [null, '', /nondividend/i], ['federalWithheld', '4 — Federal tax withheld', /federal income tax with/i],
    ['reit', '5 — Section 199A dividends', /section 199a/i], [null, '', /investment expenses/i], ['foreignTax', '7 — Foreign tax paid', /foreign tax paid/i],
    [null, '', /liquidation/i], ['taxExempt', '12 — Exempt-interest dividends', /exempt-interest dividends/i], [null, '', /private activity/i],
    ['stateWithheld', '16 — State tax withheld', /state tax with/i]] },
  '1099r': { title: '1099-R', is: /1099-?\s?r\b/i, money: true, issuer: /payer'?s name/i, fields: [
    ['gross', '1 — Gross distribution', /gross distribution/i], ['taxable', '2a — Taxable amount', /(2a[ .-]*)?taxable amount(?!.*not determined)/i],
    [null, '', /not determined/i], [null, '', /capital gain/i], ['federalWithheld', '4 — Federal tax withheld', /federal income tax/i],
    [null, '', /employee contributions/i], [null, '', /net unrealized/i], [null, '', /percentage of total/i], [null, '', /allocable to irr/i],
    ['stateWithheld', '14 — State tax withheld', /state tax with/i], [null, '', /state distribution/i], [null, '', /local (tax|distribution)/i],
    // Box 2a of an IRA form includes after-tax money; Form 8606 takes it out.
    ['afterTax', 'After-tax money in it (IRA only, Form 8606)', null]] },
  '1098': { title: '1098', is: /\b1098\b(?!-[a-z])/i, money: true, issuer: /recipient'?s\/lender'?s name/i, fields: [
    ['interest', '1 — Mortgage interest', /mortgage interest received/i], [null, '', /outstanding mortgage/i], [null, '', /refund of overpaid/i],
    [null, '', /mortgage insurance/i], ['points', '6 — Points paid', /points paid/i], ['propertyTax', '10 — Property tax', /(real estate|property) tax|^(10 )?other$/i]] },
  ssa1099: { title: 'SSA-1099', is: /ssa-?1099/i, money: true, fields: [
    ['benefits', '5 — Net benefits', /net benefits/i], [null, '', /benefits paid/i], [null, '', /benefits repaid/i],
    ['federalWithheld', '6 — Federal tax withheld', /voluntary federal income tax/i]] },
  '1099b': { title: '1099-B', fields: [['shortTerm', 'Net short-term gain or loss'], ['longTerm', 'Net long-term gain or loss'],
    ['federalWithheld', '4 — Federal tax withheld']] },
};
const taxFormNumber = (text, moneyOnly) => {
  const c = paystubText(text).replace(/[$\s*]/g, '');
  const m = c.match(/^(\(|-)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{0,2})?(\)|-)?$/);
  if (!m || (moneyOnly && !/\.\d{2}$/.test(m[2] + (m[3] || '')))) return null;
  // On a K-1 bare digits may be a box number, a code or a year.
  if (!moneyOnly && !m[3] && !/,/.test(m[2]) && (m[2].length < 3 || /^(19|20)\d\d$/.test(m[2]) || m[2].length > 8)) return null;
  const v = parseFloat(m[2].replace(/,/g, '') + (m[3] || ''));
  return m[1] || m[4] ? -v : v;
};
const readTaxForm = (type, allLines) => {
  const def = TAX_FORMS[type];
  // A K-1 arrives with worksheets and a state copy that reuse its wording, so
  // only the page that looks most like the form itself is read.
  let lines = allLines;
  if (/^k1/.test(type)) {
    const seen = {};
    allLines.forEach(l => l.cells.forEach(c => def.fields.forEach(([key, , find], at) => {
      if (key && find && find.test(c.text)) (seen[l.page] = seen[l.page] || new Set()).add(at);
    })));
    const page = Object.keys(seen).sort((a, b) => seen[b].size - seen[a].size || a - b)[0];
    lines = allLines.filter(l => String(l.page) === page);
  }
  const labels = [], numbers = [];
  lines.forEach((line, row) => line.cells.forEach((c, i) => {
    const ch = (c.x2 - c.x) / Math.max(1, c.text.length);
    let text = c.text, code = null, coded = text.match(/^([A-Z]{1,2})\*? +([($-]?[\d,.]+\)?)$/);
    if (coded) { code = coded[1]; text = coded[2]; }
    else if (i > 0 && /^[A-Z]{1,2}\*?$/.test(line.cells[i - 1].text) && c.x - line.cells[i - 1].x2 < 130) code = line.cells[i - 1].text.replace('*', '');
    let v = taxFormNumber(text, def.money);
    // One or two bare digits are an amount only when no words follow them: a box
    // number always has its label beside it.
    if (v === null && !def.money && /^\(?-?\d{1,2}\)?$/.test(text) && !(line.cells[i + 1] && line.cells[i + 1].x - c.x2 < 40)
      && lines[row - 1] && c.x2 - c.x < 40
      && ![lines[row - 1], lines[row + 1]].some(o => o && o.page === line.page && Math.abs(o.y - line.y) <= 5 && o.cells.some(q => q.x > c.x && q.x - c.x2 < 40))) v = /[(-]/.test(text) ? -parseInt(text.replace(/\D/g, ''), 10) : parseInt(text, 10);
    if (v !== null) { numbers.push({ v, code, row, page: line.page, y: line.y, x: c.x, x2: c.x2 }); return; }
    def.fields.forEach(([key, , find, codes], at) => {
      const m = find && c.text.match(find);
      if (m) labels.push({ key, codes, at, page: line.page, y: line.y, x: c.x + m.index * ch, x2: c.x2 });
    });
  }));
  const found = {}, notes = [], spare = [];
  numbers.forEach(n => {
    const mid = (n.x + n.x2) / 2;
    // Beside: the closest label to the left on this line. Beneath: the closest
    // line above, within a box's height, whose column this number stands in.
    // A K-1 is all boxes, so a label far to the left there is another column's.
    const beside = labels.filter(l => l.page === n.page && Math.abs(l.y - n.y) <= 4 && l.x < n.x).sort((a, b) => b.x - a.x)[0];
    const above = labels.filter(l => l.page === n.page && n.y - l.y > 4 && n.y - l.y <= (l.codes !== undefined ? 100 : 36) && l.x - 34 <= mid && mid - l.x < 200
      && !labels.some(o => o !== l && o.page === l.page && Math.abs(o.y - l.y) <= 8 && o.x > l.x + 20 && o.x - 6 <= mid))
      .sort((a, b) => (Math.abs(a.y - b.y) > 8 ? b.y - a.y : (a.x - 6 > mid) - (b.x - 6 > mid) || b.x - a.x))[0];
    const near = beside && n.x - beside.x2 > -2 && n.x - beside.x2 < 40 && !(above && above.x > beside.x2);
    const l = near ? beside : above || (def.money ? beside : null);
    if (!l || !l.key) { spare.push(n); return; }
    if (l.codes && !(n.code && l.codes.test(n.code))) return;
    // Cash and property gifts in the deductions box go to Schedule A instead.
    if (l.codes === null && /^[A-G]$/.test(n.code || '')) { notes.push({ kind: 'charity', amount: Math.abs(n.v) }); return; }
    (found[l.key] = found[l.key] || []).push(n);
  });
  // Some payrolls print the state boxes with the amount over its label.
  if (type === 'w2') spare.forEach(n => {
    const mid = (n.x + n.x2) / 2;
    const l = labels.filter(q => q.page === n.page && q.y - n.y > 4 && q.y - n.y <= 14 && q.x <= mid && mid - q.x < 120).sort((a, b) => b.x - a.x)[0];
    if (l && /^b1[679]$/.test(l.key || '') && !(found[l.key] || []).some(f => !f.under)) (found[l.key] = found[l.key] || []).push({ ...n, under: true });
  });
  const boxes = {}, unsure = [];
  Object.entries(found).forEach(([k, list]) => {
    // Forms print several copies of themselves, so a repeat is not a second amount.
    const distinct = [...new Set(list.map(n => n.v))];
    boxes[k] = k === 'b13_deductions' ? distinct.reduce((s, v) => s + Math.abs(v), 0) : k === 'b19_distributions' ? Math.abs(distinct[0]) : distinct[0];
    if (distinct.length > 1 && k !== 'b13_deductions') unsure.push(k);
  });
  // The payer's name: the first line of words under its heading.
  let issuer = '';
  if (def.issuer) {
    for (let i = 0; i < lines.length && !issuer; i++) {
      const h = lines[i].cells.find(c => def.issuer.test(c.text));
      if (!h) continue;
      for (const line of lines.slice(i + 1, i + 6)) {
        if (line.page !== lines[i].page || line.y - lines[i].y > 45) break;
        const c = line.cells.find(q => Math.abs(q.x - h.x) < 45);
        if (c && /[a-z]{2}/i.test(c.text) && !/province|country|zip|telephone|street|code|\d-\d{4}/i.test(c.text)) { issuer = c.text.replace(/ as agent for$/i, '').slice(0, 60); break; }
      }
    }
  }
  return { type, boxes, unsure, notes, issuer };
};
const parseTaxDocument = (pages = []) => {
  const lines = paystubLines(pages, (t) => taxFormNumber(t) !== null);
  const all = lines.map(l => l.cells.map(c => c.text).join(' ')).join('\n');
  // The tax year is printed on its own. Other years on the page are revision and
  // printing dates.
  const alone = lines.flatMap(l => l.cells.map(c => c.text)).find(t => /^20[2-3]\d$/.test(t));
  const dated = all.replace(/\(rev[^)]*\)/gi, '').replace(/\d{1,2}\/\d{1,2}\/\d{2,4}/g, '');
  const year = alone || (dated.match(/(?:calendar year|tax year|statement|form 1099\S*|w-2)\D{0,40}\b(20[2-3]\d)\b/i) || dated.match(/\b(20[2-3]\d)\b/) || [])[1];
  const types = /schedule k-?1/i.test(all) ? [TAX_FORMS.k1s.is.test(all) ? 'k1s' : TAX_FORMS.k1p.is.test(all) ? 'k1p' : null].filter(Boolean)
    : ['ssa1099', '1099int', '1099div', '1099r', '1098', 'w2'].filter(t => TAX_FORMS[t].is.test(all));
  const docs = types.map(t => readTaxForm(t, lines)).filter(d => Object.values(d.boxes).some(v => v));
  docs.forEach(d => {
    d.year = year ? Number(year) : null;
    if (d.type === '1099r') {
      // The IRA/SEP/SIMPLE tick sits under its own label, near other ticks.
      const near = lines.flatMap(l => l.cells.filter(c => /\bira ?\//i.test(c.text)).map(c => ({ page: l.page, y: l.y, x: c.x, x2: c.x2 })));
      d.kind = near.some(h => lines.some(l => l.page === h.page && l.y - h.y > -3 && l.y - h.y < 40
        && l.cells.some(c => /^x$/i.test(c.text) && c.x > h.x - 12 && c.x < h.x2 + 25))) ? 'ira' : 'plan';
      if (d.boxes.taxable === undefined) d.boxes.taxable = 0;
    }
    if (!/^k1/.test(d.type)) return;
    // The section 199A figures come on an attached statement, one line each.
    const start = lines.findIndex((l, i) => /199a|qualified business income/i.test(l.cells.map(c => c.text).join(' '))
      && lines.slice(i, i + 40).some(q => /w-?2 wages/i.test(q.cells.map(c => c.text).join(' '))));
    if (start < 0) return;
    let qbi = null;
    const known = /w-?2 wages|ubia|unadjusted basis|ordinary (business )?income|rental income|qualified business income|\bqbi\b/i;
    const words = (l) => (l ? l.cells.map(c => c.text).filter(t => taxFormNumber(t) === null).join(' ') : '');
    const part = lines.slice(start, start + 45).filter(l => l.page === lines[start].page);
    part.forEach((l, i) => {
      const v = l.cells.map(c => taxFormNumber(c.text)).filter(x => x !== null).pop();
      if (v === undefined) return;
      // A label can be split over the lines above and below its amount.
      const beside = (q) => (q && Math.abs(q.y - l.y) < 14 && !q.cells.some(c => taxFormNumber(c.text) !== null) ? words(q) : '');
      const text = known.test(words(l)) ? words(l) : `${beside(part[i - 1])} ${words(l)} ${beside(part[i + 1])}`.replace(/\s+/g, ' ');
      if (/w-?2 wages/i.test(text)) d.boxes.b20z_w2Wages = d.boxes.b20z_w2Wages ?? v;
      else if (/ubia|unadjusted basis/i.test(text)) d.boxes.b20z_ubia = d.boxes.b20z_ubia ?? v;
      else if (/ordinary (business )?income|rental income|^\W*(qbi|qualified business income)\b/i.test(text)) qbi = (qbi || 0) + v;
    });
    if (qbi !== null) d.boxes.b20z_qbi = qbi;
  });
  docs.filter(d => /^k1/.test(d.type)).forEach(d => {
    // Some preparers attach a basis worksheet, which gives the starting basis.
    const row = lines.find(l => /adjusted basis from preceding year/i.test(l.cells.map(c => c.text).join(' ')));
    const v = row && row.cells.map(c => taxFormNumber(c.text)).filter(x => x !== null).pop();
    if (Number.isFinite(v)) d.basisStart = v;
  });
  // A brokerage statement sums its sales in rows. A row counts only when its own
  // gain agrees with its proceeds, cost and disallowed wash sales.
  const sales = { shortTerm: 0, longTerm: 0 };
  lines.forEach(l => {
    const kind = (l.cells.map(c => c.text).join(' ').match(/^(short|long)-term transactions/i) || [])[1];
    const v = l.cells.map(c => paystubNumber(c.text)).filter(x => x !== null);
    if (kind && v.length >= 5 && (Math.abs(v[0] - v[1] + v[3] - v[4]) < 1.5 || Math.abs(v[0] - v[1] - v[4]) < 1.5)) sales[`${kind.toLowerCase()}Term`] += v[4];
  });
  if (sales.shortTerm || sales.longTerm) {
    const r2 = (x) => Math.round(x * 100) / 100;
    docs.push({ type: '1099b', boxes: { shortTerm: r2(sales.shortTerm), longTerm: r2(sales.longTerm) }, unsure: [], notes: [], issuer: docs[0] ? docs[0].issuer : '', year: year ? Number(year) : null });
  }
  return { docs, year: year ? Number(year) : null };
};
// A W-2 carries its own arithmetic: Social Security is 6.2% of box 3 and Medicare
// at least 1.45% of box 5. If they agree, the boxes were read from the right places.
const taxFormCheck = (type, b = {}) => {
  if (type !== 'w2' || !(n_(b.b5) > 0) || !(n_(b.b6) > 0)) return null;
  const ss = n_(b.b3) * FICA_SS_RATE, med = n_(b.b5) * FICA_MEDICARE_RATE;
  const extra = Math.max(0, n_(b.b5) - 200000) * FICA_ADDITIONAL_MEDICARE_RATE;
  return { agrees: Math.abs(ss - n_(b.b4)) < 2 && (Math.abs(med - n_(b.b6)) < 2 || Math.abs(med + extra - n_(b.b6)) < 2) };
};

// Federal estimated payment dates for a tax year (§6654(c)). A date on a weekend
// or holiday moves to the next business day: Emancipation Day in Washington moves
// some Aprils, and Martin Luther King Day some Januaries.
const estimatedTaxDueDates = (taxYear) => {
  const iso = (d) => d.toISOString().slice(0, 10), day = 86400000;
  const holidays = [taxYear, taxYear + 1].flatMap(y => {
    const e = new Date(Date.UTC(y, 3, 16)), w = e.getUTCDay();
    const mlk = new Date(Date.UTC(y, 0, 15 + (8 - new Date(Date.UTC(y, 0, 15)).getUTCDay()) % 7));
    return [iso(new Date(e.getTime() + (w === 6 ? -day : w === 0 ? day : 0))), iso(mlk)];
  });
  return [[taxYear, 3], [taxYear, 5], [taxYear, 8], [taxYear + 1, 0]].map(([y, m]) => {
    let d = new Date(Date.UTC(y, m, 15));
    while (d.getUTCDay() % 6 === 0 || holidays.includes(iso(d))) d = new Date(d.getTime() + day);
    return iso(d);
  });
};

// ── THE NEXT TAX YEAR ────────────────────────────────────────────────────────
// The tab holds one tax year at a time and keeps the others beside it, so last
// year can be finished in the spring while this year is already under way.
const currentYearIsEmpty = (cy = {}) => !(cy.payroll || []).length && !(cy.k1s || []).length && !(cy.w2s || []).length && !(cy.forms || []).length
  && !Object.values(cy.otherIncome || {}).some(v => Number(v))
  && !Object.values(cy.adjustments || {}).some(v => Number(v))
  && !Object.entries(cy.deductions || {}).some(([k, v]) => k !== 'mode' && Number(v))
  && !['federal', 'state'].some(k => ((cy.estimatedPayments || {})[k] || []).some(v => Number(v)))
  && !Number((cy.priorYearReturn || {}).agi) && !Number((cy.priorYearReturn || {}).totalTax);

const priorReturnFrom = (cy, pi) => {
  // The filed return, once it has been typed in, beats this tab's own figures.
  const filed = cy.filedReturn || {};
  if (n_(filed['11']) > 0 && Number.isFinite(filed['24'])) {
    return { taxYear: cy.taxYear, agi: filed['11'], totalTax: filed['24'], fromTab: true };
  }
  const r = computeTaxReturn(buildTaxSituation(cy, pi));
  return { taxYear: cy.taxYear, agi: Math.round(r.lines['11'].amount), totalTax: Math.round(r.lines['24'].amount), fromTab: true };
};

// A first estimate of `cy.taxYear + 1`: what usually repeats is carried (pay,
// deferral and withholding rates, interest, dividends, K-1s, deductions) and
// what belongs to the finished year is not (gains, payments, medical bills).
const startNextTaxYear = (cy, pi) => {
  const taxYear = cy.taxYear + 1;
  const { otherYears, ...finished } = cy;
  const share = (part, whole) => (whole > 0 ? (n_(part) / whole) * 100 : 0);
  const payroll = (cy.payroll || []).map(row => {
    const p = projectPayrollYearEnd(row, { taxYear: cy.taxYear, age: ageInTaxYear(pi, row.owner, cy.taxYear) });
    const y = p.projected;
    return {
      id: row.id, owner: row.owner, employerLabel: row.employerLabel || '', payFrequency: row.payFrequency || 'biweekly',
      asOfDate: `${taxYear}-01-01`, carriedFrom: cy.taxYear,
      ytd: Object.keys(row.ytd || {}).reduce((o, k) => ({ ...o, [k]: 0 }), { grossPay: 0 }),
      remainder: {
        payPeriodsElapsed: 0, perPeriodGross: p.periodsPerYear > 0 ? Math.round(y.grossPay / p.periodsPerYear * 100) / 100 : 0,
        deferralPercent: share(y.traditional401k, y.grossPay), rothDeferralPercent: share(y.roth401k, y.grossPay),
        section125Health: y.section125Health, hsa: y.hsa, otherPreTax: y.otherPreTax,
        federalWithheld: y.federalWithheld, stateWithheld: y.stateWithheld,
      },
    };
  });
  // What the forms showed becomes the estimate until next year's forms arrive.
  const seen = buildTaxSituation(cy, pi);
  const done = computeTaxReturn(seen);
  const typed = cy.otherIncome || {};
  const other = { ...typed, ...['taxableInterest', 'taxExemptInterest', 'ordinaryDividends', 'qualifiedDividends', 'pensions', 'iraDistributions', 'socialSecurityBenefits']
    .reduce((o, k) => (seen.income[k] || typed[k] !== undefined ? { ...o, [k]: seen.income[k] } : o), {}) };
  const { medicalExpenses, stateTaxOther, ...kept } = cy.deductions || { mode: 'auto' };
  const deductions = { ...kept, ...['mortgageInterest', 'propertyTax']
    .reduce((o, k) => (seen.deductions[k] || kept[k] !== undefined ? { ...o, [k]: seen.deductions[k] } : o), {}) };
  return {
    ...finished, taxYear, payroll,
    // Basis and unused losses go forward; this year's ending is next year's start.
    k1s: (cy.k1s || []).map((k, i) => ({ ...k, boxes: { ...(k.boxes || {}) },
      ...(n_(k.basisStart) > 0 ? { basisStart: Math.round(done.k1s[i].basis.basisEnd) } : {}) })),
    estimatedPayments: { federal: [0, 0, 0, 0], state: [0, 0, 0, 0] },
    otherIncome: { ...other, shortTermGain: 0, longTermGain: 0, otherIncome: 0,
      shortTermLossCarryforward: Math.round(done.schedules.D.shortTermCarryforwardEnd), longTermLossCarryforward: Math.round(done.schedules.D.longTermCarryforwardEnd) },
    deductions, w2s: [], forms: [], filedReturn: {},
    priorYearReturn: priorReturnFrom(cy, pi),
    otherYears: { ...(otherYears || {}), [cy.taxYear]: finished },
  };
};

// Show a year already kept. Coming back to a year whose prior-year return was
// filled from this tab refreshes it, so finishing 2026 updates 2027's target.
const switchTaxYear = (cy, year, pi) => {
  const { otherYears = {}, ...shown } = cy;
  if (!otherYears[year] || year === cy.taxYear) return cy;
  const { [year]: next, ...others } = otherYears;
  const kept = { ...others, [cy.taxYear]: shown };
  const before = kept[year - 1];
  const priorYearReturn = before && !currentYearIsEmpty(before) && ((next.priorYearReturn || {}).fromTab || !n_((next.priorYearReturn || {}).agi)) ? priorReturnFrom(before, pi) : next.priorYearReturn;
  return { ...next, priorYearReturn, otherYears: kept };
};

// A blank page for a year already finished, to check this tab against the return
// that was filed for it. Nothing is carried back: that would be guessing.
const FIRST_RETURN_YEAR = 2025;
const addPastTaxYear = (cy, year) => {
  const { otherYears = {}, ...shown } = cy;
  if (year < FIRST_RETURN_YEAR || year === cy.taxYear) return cy;
  if (otherYears[year]) return cy;
  return { taxYear: year, payroll: [], k1s: [], w2s: [], forms: [], estimatedPayments: { federal: [0, 0, 0, 0], state: [0, 0, 0, 0] },
    priorYearReturn: { taxYear: null, agi: null, totalTax: null }, otherIncome: {}, adjustments: {}, deductions: { mode: 'auto' },
    otherYears: { ...otherYears, [cy.taxYear]: shown } };
};

// The slice that describes `year`, whichever one is on screen.
const currentYearSliceFor = (cy, year) =>
  (cy && cy.taxYear !== year && cy.otherYears && cy.otherYears[year]) || cy;

// Project one payroll row to December 31.
//
// `ytd` is taken verbatim from the stub — no derivation, no guessing. Only the
// REMAINDER is modeled, which is also the only part a December decision can
// still change. Overriding `deferralPercent` re-projects just the periods that
// have not happened yet, which is what makes "should I change my election for
// the rest of the year" a question the tool can actually answer.
const projectPayrollYearEnd = (row = {}, opts = {}) => {
  const taxYear = opts.taxYear || row.taxYear || BASE_TAX_YEAR;
  const freq = row.payFrequency || 'biweekly';
  const ytd = row.ytd || {};
  const rem = row.remainder || {};
  // Checks in the whole year. Overridable because the standard figure is wrong
  // in a 27-check biweekly year or a 53-check weekly one, and being wrong here
  // misstates both the remaining run and the §402(g) projection.
  const schedule = row.asOfIsPayDate ? payScheduleFrom(row.asOfDate, freq, taxYear) : null;
  const per = (Number.isFinite(rem.payPeriodsPerYear) && rem.payPeriodsPerYear > 0)
    ? rem.payPeriodsPerYear
    : schedule ? schedule.elapsed + schedule.remaining
    : (PAY_PERIODS_PER_YEAR[freq] || PAY_PERIODS_PER_YEAR.biweekly);

  // Checks so far. A payday counts exactly; any other date is an estimate, and
  // the override corrects either.
  const estimatedElapsed = schedule ? Math.min(per, schedule.elapsed) : payPeriodsElapsed(row.asOfDate, freq, taxYear, per);
  const elapsed = Number.isFinite(rem.payPeriodsElapsed)
    ? Math.max(0, Math.min(per, rem.payPeriodsElapsed))
    : estimatedElapsed;
  const remaining = Number.isFinite(rem.payPeriodsRemaining)
    ? Math.max(0, rem.payPeriodsRemaining)
    : Math.max(0, per - elapsed);

  // Per-period gross: explicit if given, else the YTD average.
  const perPeriodGross = Number.isFinite(rem.perPeriodGross) && rem.perPeriodGross > 0
    ? rem.perPeriodGross
    : (elapsed > 0 ? n_(ytd.grossPay) / elapsed : 0);

  const bonus = n_(rem.knownBonus);
  const remainderGross = perPeriodGross * remaining + bonus;

  // Deferral election for the remaining periods. Falls back to the rate implied
  // by what has been deferred so far, so leaving it blank continues the status quo.
  const impliedRate = n_(ytd.grossPay) > 0 ? n_(ytd.preTax401kTraditional) / n_(ytd.grossPay) : 0;
  const impliedRothRate = n_(ytd.grossPay) > 0 ? n_(ytd.roth401k) / n_(ytd.grossPay) : 0;
  const tradRate = Number.isFinite(rem.deferralPercent) ? rem.deferralPercent / 100 : impliedRate;
  const rothRate = Number.isFinite(rem.rothDeferralPercent) ? rem.rothDeferralPercent / 100 : impliedRothRate;

  // §402(g) is a per-PERSON, per-YEAR cap across traditional and Roth together.
  // A solo 401(k) or a second employer's plan shares this one limit — a trap
  // worth surfacing rather than discovering on a corrective distribution.
  const L = contributionLimitsFor(opts.taxYear || new Date().getFullYear());
  const catchUp = workplaceCatchUp(n_(opts.age), L);
  const deferralCap = L.deferral + catchUp;
  const ytdDeferral = n_(ytd.preTax401kTraditional) + n_(ytd.roth401k);
  const roomRemaining = Math.max(0, deferralCap - ytdDeferral);

  let remainderTrad = remainderGross * tradRate;
  let remainderRoth = remainderGross * rothRate;
  const wanted = remainderTrad + remainderRoth;
  let cappedByLimit = false;
  if (wanted > roomRemaining) {
    cappedByLimit = true;
    const scale = wanted > 0 ? roomRemaining / wanted : 0;
    remainderTrad *= scale;
    remainderRoth *= scale;
  }

  // §125 and cafeteria-plan HSA reduce BOTH Box 1 and Box 3/5; deferrals reduce
  // only Box 1. Carried at the YTD rate unless overridden.
  const s125Rate = n_(ytd.grossPay) > 0 ? n_(ytd.section125Health) / n_(ytd.grossPay) : 0;
  const hsaRate = n_(ytd.grossPay) > 0 ? n_(ytd.hsa) / n_(ytd.grossPay) : 0;
  const remainderS125 = Number.isFinite(rem.section125Health) ? rem.section125Health : remainderGross * s125Rate;
  const remainderHSA = Number.isFinite(rem.hsa) ? rem.hsa : remainderGross * hsaRate;

  // Withholding continues at the YTD effective rate unless overridden — the
  // override is what prices a December withholding bump.
  const fedWhRate = n_(ytd.grossPay) > 0 ? n_(ytd.fedWithheld) / n_(ytd.grossPay) : 0;
  const stWhRate = n_(ytd.grossPay) > 0 ? n_(ytd.stateWithheld) / n_(ytd.grossPay) : 0;
  const remainderFedWh = Number.isFinite(rem.federalWithheld) ? rem.federalWithheld : remainderGross * fedWhRate;
  const remainderStWh = Number.isFinite(rem.stateWithheld) ? rem.stateWithheld : remainderGross * stWhRate;

  const grossPay = n_(ytd.grossPay) + remainderGross;
  const traditional = n_(ytd.preTax401kTraditional) + remainderTrad;
  const roth = n_(ytd.roth401k) + remainderRoth;
  const s125 = n_(ytd.section125Health) + remainderS125;
  const hsa = n_(ytd.hsa) + remainderHSA;
  const otherPreTax = n_(ytd.otherPreTax) + (Number.isFinite(rem.otherPreTax) ? rem.otherPreTax
    : n_(ytd.grossPay) > 0 ? remainderGross * n_(ytd.otherPreTax) / n_(ytd.grossPay) : 0);

  // The two wage bases. Roth deferrals appear in NEITHER subtraction — that is
  // the whole asymmetry.
  const ficaWages = Math.max(0, grossPay - s125 - hsa);
  const box1 = Math.max(0, ficaWages - traditional - otherPreTax);

  return {
    payFrequency: freq, periodsPerYear: per,
    periodsElapsed: elapsed, periodsRemaining: remaining, perPeriodGross,
    // What the calendar guessed, and whether the user has corrected it. Shown so
    // an off-by-one is visible rather than silently propagating into the gross.
    estimatedPeriodsElapsed: estimatedElapsed,
    periodsExact: !!schedule,
    periodsElapsedOverridden: Number.isFinite(rem.payPeriodsElapsed),
    periodsPerYearOverridden: Number.isFinite(rem.payPeriodsPerYear) && rem.payPeriodsPerYear > 0,
    deferral: {
      cap: deferralCap, catchUp, ytd: ytdDeferral,
      roomRemaining, projectedTotal: traditional + roth,
      cappedByLimit,
      traditionalRateApplied: tradRate, rothRateApplied: rothRate,
    },
    projected: {
      grossPay,
      fedTaxableWages: box1,             // W-2 Box 1
      socialSecurityWages: ficaWages,    // W-2 Box 3
      medicareWages: ficaWages,          // W-2 Box 5
      traditional401k: traditional,
      roth401k: roth,
      employerMatch: n_(ytd.employerMatch) + n_(rem.employerMatch),
      section125Health: s125, hsa, otherPreTax,
      federalWithheld: n_(ytd.fedWithheld) + remainderFedWh,
      stateWithheld: n_(ytd.stateWithheld) + remainderStWh,
    },
    remainder: {
      grossPay: remainderGross, traditional401k: remainderTrad, roth401k: remainderRoth,
      federalWithheld: remainderFedWh, stateWithheld: remainderStWh,
    },
  };
};

// ── THRESHOLDS THAT WERE INLINE ──────────────────────────────────────────────
// These two sets were literals inside the functions that used them, which was
// fine while nothing else needed to know where the edges were. The breakpoint
// table needs to name them, and a table that quotes a number the engine does not
// actually use is worse than no table — so they are hoisted rather than copied.
//
// Neither is inflation-indexed. IRC §86 has fixed the Social Security
// provisional-income thresholds at these figures since 1984 and 1993, and §1411
// fixed the NIIT thresholds in 2013. They are not oversights: Congress wrote
// them without indexation, which is why an ever-growing share of benefits is
// taxable each year and why the NIIT reaches steadily further down.
const SS_PROVISIONAL_THRESHOLDS = {
  married_joint:    { base: 32000, max: 44000 },
  single:           { base: 25000, max: 34000 },
  head_of_household:{ base: 25000, max: 34000 },
  // MFS living together has $0 thresholds — 85% of benefits from the first dollar.
  married_separate: { base: 0, max: 0 },
};

const NIIT_THRESHOLDS = {
  single: 200000,
  married_joint: 250000,
  married_separate: 125000,
  head_of_household: 200000,
};

// ── ROTH CONVERSION MODE: ONE DEFINITION ─────────────────────────────────────
// There are three ways to specify a conversion — a fixed amount, fill to a tax
// bracket, fill to an IRMAA tier — and a dozen places that need to ask "is one
// planned?", "which?", or "give me this plan with conversions switched off".
//
// Before these helpers each of those places tested `amount > 0 || bracket`
// inline. Adding the IRMAA mode broke every one of them at once, and broke them
// SILENTLY: a plan filling to an IRMAA tier has neither a bracket label nor an
// amount, so a no-conversion baseline built by clearing those two still
// converted, and the with-versus-without comparison that the whole simulator
// rests on was measuring a plan against itself.
//
// The lesson is that a mode flag which can be absent is not safe to detect by
// its absence. These live in the engine rather than the UI so the Web Worker —
// which builds its own baselines and candidate strategies — shares them.
// A stage does something only if it names a target. Stated once, because the
// same predicate has to decide BOTH which stages survive into a schedule and
// whether a schedule counts as a plan at all — and two copies of it is exactly
// how a plan came to convert $1.7M while reporting that it converted nothing.
const conversionStageIsEffective = (s) =>
  !!s && ((s.amount || 0) > 0 || !!s.bracket || Number.isInteger(s.irmaaTier));

const rothConversionModeOf = (pi) => {
  if (!pi) return 'none';
  // Checked FIRST, and that order is the fix. conversionStagesOf consults an
  // explicit schedule before any scalar mode, so a staged plan converts on its
  // stages — and every gate keyed to this function has to agree with what the
  // projection actually does. It did not: a schedule filling to 24% and then
  // holding an IRMAA tier converted $1.7M over eight years while
  // rothConversionIsPlanned returned false, which switched off the optimizer's
  // current-plan row, the conversion roadmap, the deferral panel's early-
  // conversion arm and every UI panel gated on it.
  //
  // The comment on rothConversionModeLabel below describes this same bug being
  // fixed for IRMAA-tier plans — a report contradicting itself. Stages were
  // added afterwards and reintroduced it one layer up.
  if (Array.isArray(pi.rothConversionStages)
      && pi.rothConversionStages.some(conversionStageIsEffective)) return 'staged';
  if (Number.isInteger(pi.rothConversionIrmaaTier)) return 'irmaa';
  if (pi.rothConversionBracket) return 'bracket';
  if ((pi.rothConversionAmount || 0) > 0) return 'fixed';
  return 'none';
};

const rothConversionIsPlanned = (pi) => rothConversionModeOf(pi) !== 'none';

// A copy of the plan with every conversion mode cleared. Clearing a subset is
// the bug this exists to prevent: whatever is left standing keeps converting.
const withoutRothConversions = (pi) => ({
  ...pi,
  rothConversionAmount: 0,
  rothConversionBracket: '',
  rothConversionIrmaaTier: null,
  // Stages have to go too, and this is the whole reason: conversionStagesOf
  // consults an explicit schedule BEFORE any of the scalar modes, so a schedule
  // left in place silently overrides the target being set. In the optimizer that
  // meant a user with a staged plan got a sweep in which every candidate — 12%
  // fill, 32% fill, drain-everything — produced the identical projection, all of
  // them being their own plan wearing twenty different labels. The three fields
  // above were cleared for exactly this reason; stages were added later and this
  // was not updated with them.
  rothConversionStages: null,
});

// A copy of the plan converting to exactly ONE target. Used to build candidate
// strategies for the optimizer sweep, where leaving an inherited mode in place
// would let it override the candidate and make every candidate identical.
const withRothConversionTarget = (pi, target = {}) => ({
  ...withoutRothConversions(pi),
  // A staged schedule is a target in its own right — "fill to 24% while IRMAA
  // cannot see it, then hold an IRMAA tier once it can" is not expressible as any
  // single bracket or tier. Passed explicitly so it is opted into, never
  // inherited.
  ...(Array.isArray(target.stages) && target.stages.length ? { rothConversionStages: target.stages } : {}),
  ...(target.bracket ? { rothConversionBracket: target.bracket } : {}),
  ...(Number.isInteger(target.irmaaTier) ? { rothConversionIrmaaTier: target.irmaaTier } : {}),
  ...(target.amount > 0 ? { rothConversionAmount: target.amount } : {}),
  ...(target.startAge !== undefined ? { rothConversionStartAge: target.startAge } : {}),
  ...(target.endAge !== undefined ? { rothConversionEndAge: target.endAge } : {}),
});
// ── IRMAA AS A CONVERSION CEILING ────────────────────────────────────────────
// Filling to the top of a tax bracket and filling to the top of an IRMAA tier
// are different targets that cannot be reconciled, because they are measured on
// different bases: a bracket top is TAXABLE INCOME, an IRMAA edge is MAGI. For
// MFJ in 2026 the top of the 22% bracket is $211,400 of taxable income, which is
// roughly $243,600 of MAGI — about $25,600 past the first IRMAA edge at
// $218,000, and still nowhere near the next one at $274,000. So "fill to 22%"
// buys a surcharge and gets nothing for it.
//
// The asymmetry in what the two cost is the reason this matters. Stepping from
// the 22% bracket into the 24% costs two cents on the next dollar. Crossing an
// IRMAA edge by ONE dollar costs the whole tier step — for a married couple both
// on Medicare, $2,297 to $3,473 depending on the edge — which is an effectively
// infinite marginal rate on that dollar.
//
// Timing: IRMAA runs on a two-year lookback, so a conversion in year Y sets the
// premium paid in Y+2, and the edge that matters is the one indexed to Y+2 (not
// to Y). Before age 63 a conversion has no IRMAA consequence at all, because the
// person is not yet on Medicare when the surcharge would land — the ceiling
// still applies as a plain MAGI target in those years, which is a coherent thing
// to want, but it is not buying anything.
const IRMAA_TIER_LOOKBACK_YEARS = 2;
// Medicare's start age, named so the "last year invisible to IRMAA" derivation
// below reads as arithmetic rather than as two magic numbers that happen to be
// three apart.
const MEDICARE_ELIGIBILITY_AGE = 65;
// How far under the edge to stop. A projected MAGI that lands exactly ON an edge
// is one rounding error, one unexpected 1099, or one fund distribution away from
// crossing it and owing the whole surcharge. A thousand dollars of headroom
// costs at most a few hundred in forgone conversion and removes that cliff risk.
// Surfaced in the UI rather than hidden, so the tradeoff is the user's to see.
const IRMAA_FILL_SAFETY_MARGIN = 1000;

// The MAGI ceiling for a given IRMAA tier, indexed to the year the surcharge is
// actually paid. `tierIndex` is the tier you want to STAY IN, so the ceiling is
// that tier's own maxIncome. The top tier has no ceiling and returns null.
const irmaaTierCeiling = (tierIndex, filingStatus, yearsFromNow = 0, inflationRate = 0.03) => {
  const { table: byStatus, factor } = publishedFor('irmaa', yearsFromNow + IRMAA_TIER_LOOKBACK_YEARS, inflationRate);
  const table = byStatus[filingStatus]
    || byStatus[filingStatus === 'head_of_household' ? 'single' : 'married_joint']
    || byStatus.married_joint;
  const tier = table[tierIndex];
  if (!tier || tier.maxIncome === Infinity) return null;
  // Indexed to Y+2 because that is the year whose thresholds the surcharge is
  // measured against — using this year's would tighten the ceiling every year by
  // exactly one year of indexation.
  return tier.maxIncome * factor;
};

// ── ORDINARY BRACKET ROOM ────────────────────────────────────────────────────
// Pre-tax dollars a year can still recognise as ordinary income before its
// ordinary TAXABLE income crosses the top of `bracket`. Shared by the
// bracket-fill WITHDRAWAL order (spend pre-tax up to the bracket top, then
// switch to Roth/brokerage) and kept in the same shape as the Roth-conversion
// bracket fill so the two cannot disagree about where a bracket ends.
//
// Same three subtleties as the conversion solve: the bracket top is a
// post-deduction figure so the draw is grossed up by the deduction; every
// ordinary dollar can drag up to $0.85 of Social Security into income; and the
// senior deduction phases out with MAGI. All three are monotone in the draw, so
// the answer is found by bisection.
//   ordinaryBase        AGI-side ordinary income already booked (ex SS, ex the draw)
//   capitalGains        preferential income: in the Pub 915 base, not in the bracket
//   preTaxDeduction     added back for the deduction's MAGI test only
const ordinaryBracketRoom = (bracket, {
  filingStatus, taxIndexYears = 0, inflationRate = 0.03, inflationFactor = 1,
  ordinaryBase = 0, capitalGains = 0, totalSocialSecurity = 0, preTaxDeduction = 0,
  fedOpts = (magi) => ({ magi }),
} = {}) => {
  const idx = RATE_TO_BRACKET_IDX[bracket];
  if (idx === undefined) return 0;
  // The year's own bracket edge. (inflationFactor is no longer read: a caller's
  // factor measured from today put the edge a year's inflation off in 2027+.)
  const cap = bracketsFor(filingStatus, taxIndexYears, inflationRate)[idx].max;
  if (!Number.isFinite(cap)) return 0; // the top bracket has no top to fill to
  const base = Math.max(0, ordinaryBase);
  const deductionAt = (magi) => getFederalDeduction(filingStatus, taxIndexYears, inflationRate, fedOpts(magi));
  const taxableAt = (X) => {
    const nonSS = base + X + capitalGains;
    const ssT = calculateSocialSecurityTaxableAmount(totalSocialSecurity, nonSS, filingStatus);
    return base + X + ssT - deductionAt(nonSS + ssT + preTaxDeduction);
  };
  const hiBound = Math.max(0, cap + deductionAt(base + capitalGains + preTaxDeduction) - base);
  if (hiBound <= 0 || taxableAt(0) >= cap) return 0;
  if (taxableAt(hiBound) <= cap) return hiBound;
  let lo = 0, hi = hiBound;
  for (let i = 0; i < 60 && hi - lo > 0.005; i++) {
    const mid = (lo + hi) / 2;
    if (taxableAt(mid) > cap) hi = mid; else lo = mid;
  }
  return lo;
};

// Labels for the tier picker, priced per household so the choice is legible.
// The surcharge shown is what STAYING IN this tier costs per year once on
// Medicare, which is what makes "one tier lower" a quantified decision.
const irmaaTierOptions = (filingStatus, numMedicareEligible = 2, year = new Date().getFullYear()) => {
  const { table: byStatus } = publishedFor('irmaa', Math.min(year, LATEST_PUBLISHED_TAX_YEAR) - BASE_TAX_YEAR);
  const table = byStatus[filingStatus]
    || byStatus[filingStatus === 'head_of_household' ? 'single' : 'married_joint']
    || byStatus.married_joint;
  return table.map((t, i) => ({
    index: i,
    ceiling: t.maxIncome === Infinity ? null : t.maxIncome,
    annualSurchargePerHousehold: (t.partB + t.partD) * 12 * Math.max(1, numMedicareEligible),
    isTop: t.maxIncome === Infinity,
  }));
};
// A one-line description of the conversion strategy, for anywhere that reports
// what the plan is doing. It lives here rather than in the UI because it kept
// being re-implemented there and kept being re-implemented WRONG: three separate
// places described the strategy by testing for a bracket and then for an amount,
// and each of them reported "None planned" for an IRMAA-tier plan. The Plan
// Summary Report did it while the Key Outcomes section of the same page
// correctly showed $1.3M converted — a report contradicting itself.
//
// `fmt` formats a dollar amount; the default keeps the engine free of UI
// dependencies while still producing something readable in a test.
const rothConversionModeLabel = (pi, fmt = (v) => '$' + Math.round(v).toLocaleString()) => {
  switch (rothConversionModeOf(pi)) {
    case 'irmaa': {
      const opts = irmaaTierOptions(pi.filingStatus,
        pi.filingStatus === 'married_joint' ? 2 : 1);
      const o = opts[pi.rothConversionIrmaaTier];
      return o && o.ceiling
        ? `staying under ${fmt(o.ceiling)} MAGI (IRMAA tier ${pi.rothConversionIrmaaTier})`
        : 'staying within an IRMAA tier';
    }
    case 'bracket': return `filling to the ${pi.rothConversionBracket} bracket`;
    case 'fixed':   return `${fmt(pi.rothConversionAmount || 0)}/yr`;
    case 'staged': {
      const st = conversionStagesOf(pi);
      const one = (x) => x.bracket ? `${x.bracket} to age ${x.endAge}`
        : Number.isInteger(x.irmaaTier) ? `IRMAA tier ${x.irmaaTier} to age ${x.endAge}`
        : `${fmt(x.amount || 0)}/yr to age ${x.endAge}`;
      return st.length ? `a ${st.length}-stage schedule — ${st.map(one).join(', then ')}`
                       : 'a staged schedule';
    }
    default:        return 'none planned';
  }
};

// ── A CONVERSION SCHEDULE WITH MORE THAN ONE SETTING ─────────────────────────
// One target across the whole window is the wrong shape for the decision this
// feature exists to serve. The years before Medicare reads your income are
// genuinely cheaper than the years after: at 62 a conversion costs bracket and
// nothing else, and at 63 the same conversion also buys a Part B surcharge two
// years out. A plan that converts hard while it is free and throttles when it
// stops being free is not an exotic strategy — it is the obvious one, and until
// now there was no way to express it.
//
// A stage is the existing three-mode target plus an age range. `stages` is the
// whole schedule; the flat rothConversion* fields remain the one-stage case and
// are synthesized into a stage here, so every existing plan, scenario, export
// and optimizer candidate keeps working untouched.
//
// Stages are resolved per year rather than blended: a year belongs to exactly
// one stage. Overlaps resolve to the FIRST matching stage, so a schedule that
// was edited into an inconsistent state converts at some defensible rate rather
// than at the sum of two targets.
const conversionStagesOf = (pi) => {
  if (!pi) return [];
  const explicit = Array.isArray(pi.rothConversionStages) ? pi.rothConversionStages : null;
  if (explicit && explicit.length) {
    return explicit
      .filter(conversionStageIsEffective)
      .map((s, i) => ({
        index: i,
        label: s.label || `Stage ${i + 1}`,
        startAge: Number.isFinite(s.startAge) ? s.startAge : 0,
        endAge: Number.isFinite(s.endAge) ? s.endAge : MAX_AGE,
        amount: s.amount || 0,
        bracket: s.bracket || '',
        irmaaTier: Number.isInteger(s.irmaaTier) ? s.irmaaTier : null,
      }));
  }
  if (!rothConversionIsPlanned(pi)) return [];
  const window = getDefaultRothConversionWindow(pi);
  return [{
    index: 0,
    label: 'Stage 1',
    startAge: pi.rothConversionStartAge > 0 ? pi.rothConversionStartAge : window.startAge,
    endAge: pi.rothConversionEndAge > 0 ? pi.rothConversionEndAge : window.endAge,
    amount: pi.rothConversionAmount || 0,
    bracket: pi.rothConversionBracket || '',
    irmaaTier: Number.isInteger(pi.rothConversionIrmaaTier) ? pi.rothConversionIrmaaTier : null,
  }];
};

// The stage governing a given age, or null when this year converts nothing.
const conversionStageAt = (pi, age) => {
  const stages = conversionStagesOf(pi);
  for (const s of stages) {
    if (age >= s.startAge && age <= s.endAge) return s;
  }
  return null;
};

// The staged schedule this user is actually asking for, built from their own
// plan rather than from round numbers: convert to a bracket while the income is
// invisible to Medicare, then fall back to filling an IRMAA tier once it isn't.
//
// The boundary is derived, not typed. IRMAA reads the MAGI from two years
// earlier, so the last free year is the one whose income lands the year before
// Medicare starts — and if that constant ever changes, this moves with it
// instead of quietly becoming wrong.
// The last age whose income never reaches an IRMAA calculation, and the age at
// which a given year's MAGI is finally charged. Both were derived inline in two
// places and hard-coded in a third; deriving them once means a change to the
// lookback or to the Medicare age moves every caller together instead of
// leaving one quietly wrong.
const irmaaLastFreeAge = () => MEDICARE_ELIGIBILITY_AGE - IRMAA_TIER_LOOKBACK_YEARS - 1;
const irmaaChargedAtAge = (age) => age + IRMAA_TIER_LOOKBACK_YEARS;

const irmaaAwareConversionStages = (pi, {
  freeBracket = '24%',
  chargedTier = 1,
  startAge = null,
  endAge = null,
} = {}) => {
  const window = getDefaultRothConversionWindow(pi);
  const from = startAge ?? (pi.rothConversionStartAge > 0 ? pi.rothConversionStartAge : window.startAge);
  const to = endAge ?? (pi.rothConversionEndAge > 0 ? pi.rothConversionEndAge : window.endAge);
  const lastFreeAge = irmaaLastFreeAge();

  // A window that ends before the hinge, or starts after it, is a one-stage
  // plan. Emitting an empty second stage would look like a schedule the user
  // could edit and would convert nothing.
  if (to <= lastFreeAge) {
    return [{ label: 'Before IRMAA', startAge: from, endAge: to, bracket: freeBracket, amount: 0, irmaaTier: null }];
  }
  if (from > lastFreeAge) {
    return [{ label: 'IRMAA applies', startAge: from, endAge: to, bracket: '', amount: 0, irmaaTier: chargedTier }];
  }
  return [
    { label: 'Before IRMAA', startAge: from, endAge: lastFreeAge, bracket: freeBracket, amount: 0, irmaaTier: null },
    { label: 'IRMAA applies', startAge: lastFreeAge + 1, endAge: to, bracket: '', amount: 0, irmaaTier: chargedTier },
  ];
};

// ── FEEDING THE DETAILED RETURN INTO PROJECTION YEAR 0 ───────────────────────
// Year 0 of a projection is normally a synthetic full year built from a salary
// scalar. When the Current Year tab has been filled in, most of that year has
// actually happened and is known at 1040 granularity — so the projection can
// start from reality instead of from an estimate, and the IRMAA lookback two
// years out gets a real MAGI rather than a reconstructed one.
//
// This is deliberately NARROW. The override replaces income taxes only, and only
// when the return describes the whole year. Three things gate it:
//
//   1. The user opted in (pi.useDetailedCurrentYear).
//   2. It is year 0. Later years are forecasts and the detailed return says
//      nothing about them.
//   3. No portfolio withdrawal and no Roth conversion happened in year 0. The
//      return is built from paystubs and K-1s; it does not know about a draw the
//      withdrawal solver decided on, so its tax would be too low by exactly the
//      tax on that draw. Rather than patch a partial figure — which would mean
//      reaching into the 15-iteration solver and is the one change most likely
//      to destabilise it — the override simply stands down and says why.
//
// FICA is NOT overridden. The engine computes it from earned income and the
// solver reads it while sizing withdrawals; swapping it late would change a
// number the solver had already used. The returned reconciliation reports both
// figures so any gap is visible rather than silently absorbed.
// ── ONE BASIS PER COMPARISON ─────────────────────────────────────────────────
// The gates above are per-projection, and that is a hazard for any caller whose
// answer is the DIFFERENCE between two projections. The override stands down
// when year 0 contains a Roth conversion — so a baseline with no conversion
// keeps the detailed figures while the probe that adds one falls back to the
// synthetic year, and the difference between them is then the conversion PLUS
// the whole detailed-vs-synthetic gap.
//
// Measured on the P84 fixture: a $10,000 conversion that really costs $3,366
// was reported as SAVING $11,924. Not a rounding error — the sign flips, and a
// marginal-rate curve built on it would recommend converting because it looks
// free.
//
// So: a projection whose absolute figures are reported may use the override; a
// projection that exists only to be differenced against another must share one
// basis with it. This predicate is how a caller checks, and what the tests
// assert against.
const sameCurrentYearBasis = (...projections) => {
  const flags = projections
    .filter(p => Array.isArray(p) && p.length)
    .map(p => !!p[0].detailedCurrentYear);
  return flags.every(f => f === flags[0]);
};

const detailedCurrentYearDecision = ({ yearsFromNow, year, pi = {}, currentYearReturn = null,
                                       portfolioWithdrawal = 0, rothConversion = 0 } = {}) => {
  if (!pi.useDetailedCurrentYear) return { apply: false, reason: 'not-enabled' };
  if (!currentYearReturn || !currentYearReturn.lines) return { apply: false, reason: 'no-return-supplied' };
  if (yearsFromNow !== 0) return { apply: false, reason: 'not-current-year' };
  // Last year's paystubs do not describe this year. Once the calendar turns, the
  // plan's first year is the new one and the return is still for the old.
  if (year && currentYearReturn.taxYear && currentYearReturn.taxYear !== year) {
    return { apply: false, reason: 'different-year',
      message: `Detailed current-year figures were not applied: they are for ${currentYearReturn.taxYear}, and the plan now starts in ${year}.` };
  }
  if (Math.abs(portfolioWithdrawal) > 0.5) {
    return { apply: false, reason: 'portfolio-withdrawal',
      message: 'Detailed current-year figures were not applied: this year draws from the portfolio, which the return you entered does not include.' };
  }
  if (Math.abs(rothConversion) > 0.5) {
    return { apply: false, reason: 'roth-conversion',
      message: 'Detailed current-year figures were not applied: this year includes a Roth conversion, which the return you entered does not include.' };
  }
  return { apply: true, reason: 'applied' };
};

// Map a Form 1040 onto the projection row's tax fields.
//
// The engine splits taxes differently from the form: its `federalTax` is income
// tax (ordinary + preferential + NIIT + penalties) while payroll taxes live in
// `ficaTax`. Line 24 mixes both. So line 23 is decomposed rather than added
// wholesale — additional Medicare in particular is ALREADY inside the engine's
// calculateFICA, and adding it again here would double-count it.
const taxFieldsFromReturn = (ret) => {
  const two = (ret.schedules && ret.schedules.two) || {};
  return {
    // Income tax proper. Self-employment tax has no engine equivalent, so it is
    // carried here rather than dropped; additional Medicare is excluded because
    // calculateFICA already includes it.
    federalTax: ret.lines['16'].amount + (two.niit || 0) + (two.selfEmploymentTax || 0),
    stateTax: (ret.state && ret.state.tax) || 0,
    magi: ret.lines['11'].amount,
  };
};
// ── The projected marginal rate at WITHDRAWAL ────────────────────────────────
// The other half of the traditional-vs-Roth comparison. Deferring is worth it
// only if the rate you avoid now beats the rate you pay later, and the point of
// having a 40-year projection is that it can answer the second part.
//
// Uses the MEDIAN across retirement years rather than a single year, so one
// unusual year — a large conversion, a home sale, the first RMD — does not set
// the whole answer. The full range is returned alongside it, because a plan
// spanning 10% to 32% is a materially different decision from one pinned at 22%
// even when the medians agree.
// ── WHAT A DEFERRED DOLLAR ACTUALLY COSTS WHEN IT COMES OUT ──────────────────
// projectedWithdrawalRate below answers a narrower question than its callers
// think: it returns the FEDERAL ORDINARY BRACKET and nothing else. No state, no
// Social Security torpedo, no IRMAA, no NIIT.
//
// That is fine for labelling a year "the 22% bracket". It is wrong the moment
// the figure is compared against a marginal cost measured all-in, because the
// two are not the same instrument — and the traditional-vs-Roth panel did
// exactly that, putting an all-in 25.9% today against a bracket-only 22.0%
// later and reporting the 3.9-point difference as a reason to defer. On a plan
// in Alabama the entire gap WAS the state tax the later figure had dropped.
// Same instrument on both sides, the honest answer was a dead tie.
//
// This measures the later side with the same tool as the earlier side. It also
// separates the two things a single median hides:
//
//   the smooth rate   what the next dollar costs in an ordinary year
//   the cliff years   years where that dollar also trips an IRMAA edge, which
//                     is not a rate at all — it is a step, and folding a 553%
//                     year into an average produces a number describing no year
//                     that actually happens
const projectedWithdrawalCost = (projections, pi = {}, opts = {}) => {
  const retireAge = opts.retirementAge ?? pi.myRetirementAge ?? 65;
  const probe = opts.probe || 1000;
  const rows = (projections || []).filter(p => p && p.myAge >= retireAge);
  const measured = rows
    .map(r => ({ age: r.myAge, m: marginalCostOfNextDollar({ row: r, pi, probe }) }))
    .filter(x => x.m);
  if (!measured.length) return null;

  const cliffs = measured.filter(x => x.m.detail.crossedIrmaaEdge);
  const smooth = measured.filter(x => !x.m.detail.crossedIrmaaEdge);
  // If every year is a cliff year there is nothing smooth to report; fall back
  // rather than returning null, since the caller still needs a number.
  const pool = smooth.length ? smooth : measured;
  const med = (get) => {
    const v = pool.map(get).sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)];
  };
  const rates = pool.map(x => x.m.rate).sort((a, b) => a - b);

  return {
    rate: med(x => x.m.rate),
    low: rates[0],
    high: rates[rates.length - 1],
    sample: pool.length,
    // Named so the panel can show WHY the figure is not simply the bracket.
    components: {
      federal: med(x => x.m.federalRate),
      state: med(x => x.m.stateRate),
      ssTorpedo: med(x => x.m.ratePoints.ssTorpedo),
      deductionPhaseout: med(x => x.m.ratePoints.deductionPhaseout),
      preferential: med(x => x.m.ratePoints.preferential),
    },
    // Reported, never averaged in.
    cliffYears: cliffs.length,
    cliffAges: cliffs.map(x => x.age),
    // The plain bracket, kept so a reader comparing this against a bracket
    // label elsewhere can see both and know which is which.
    bracketOnly: projectedWithdrawalRate(projections, pi).rate,
  };
};

const projectedWithdrawalRate = (projections, pi = {}) => {
  const retireAge = pi.myRetirementAge || 65;
  const rows = (projections || []).filter(p => p && p.myAge >= retireAge);
  if (!rows.length) return { rate: 0, sample: 0, low: 0, high: 0 };
  const rates = rows.map(p => topMarginalBracket(
    Math.max(0, (p.taxableIncome || 0) - (p.federalDeduction || 0)),
    p.filingStatus || pi.filingStatus,
    (p.year || BASE_TAX_YEAR) - BASE_TAX_YEAR,
    pi.inflationRate || 0.03
  )).sort((a, b) => a - b);
  return {
    rate: rates[Math.floor(rates.length / 2)],
    sample: rates.length,
    low: rates[0],
    high: rates[rates.length - 1],
  };
};

// The age that counts on a given year's return. The plan's ages move on with
// the calendar, so last year's return would otherwise be worked out a year too
// old: an extra 65+ deduction, a catch-up limit not yet earned.
const ageInTaxYear = (pi, owner, taxYear) => {
  const age = n_(owner === 'spouse' ? pi.spouseAge : pi.myAge);
  const born = owner === 'spouse' ? pi.spouseBirthYear : pi.myBirthYear;
  const now = new Date().getFullYear();
  return taxYear !== now && born && age + born === now ? taxYear - born : age;
};

// ── Assemble a `situation` for computeTaxReturn from the currentYear slice ───
// One place where the app's stored shape becomes the tax engine's input shape,
// so the UI never has to know how a paystub turns into a 1040 line.
const buildTaxSituation = (cy = {}, pi = {}, opts = {}) => {
  const taxYear = cy.taxYear || opts.taxYear || BASE_TAX_YEAR;
  const payroll = (cy.payroll || []).map(row => ({
    row,
    projected: projectPayrollYearEnd(row, {
      taxYear,
      age: ageInTaxYear(pi, row.owner, taxYear),
    }),
  }));

  const other = cy.otherIncome || {};
  // A W-2 is the final figure, so it replaces the paycheck estimate it names.
  const w2s = cy.w2s || [];
  const replaced = new Set(w2s.map(w => w.payrollId).filter(Boolean));
  const base = PUBLISHED_FIGURES.wageBase.years[taxYear];
  const wb = publishedFor('wageBase', taxYear - BASE_TAX_YEAR, pi.inflationRate ?? 0.03);
  const wageBase = base || wb.table * wb.factor;
  const jobs = [
    ...payroll.filter(p => !replaced.has(p.row.id)).map(p => {
      const y = p.projected.projected, ss = Math.min(n_(y.socialSecurityWages), wageBase);
      return { owner: p.row.owner || 'me', wages: y.fedTaxableWages, stateWages: y.fedTaxableWages, federal: y.federalWithheld, state: y.stateWithheld,
        ssWages: y.socialSecurityWages, ssTax: ss * FICA_SS_RATE, medicareWages: y.medicareWages,
        extraMedicare: Math.max(0, n_(y.medicareWages) - 200000) * FICA_ADDITIONAL_MEDICARE_RATE, local: 0 };
    }),
    ...w2s.map(w => {
      const b = w.boxes || {};
      return { owner: w.owner || 'me', wages: b.b1, stateWages: n_(b.b16) || n_(b.b1), federal: b.b2, state: b.b17,
        ssWages: b.b3, ssTax: n_(b.b4), medicareWages: b.b5,
        // Under a dollar is rounding on the form, not extra tax.
        extraMedicare: ((x) => (x > 1 ? x : 0))(n_(b.b6) - n_(b.b5) * FICA_MEDICARE_RATE), local: b.b19 };
    }),
  ];
  const sum = (k) => jobs.reduce((s, j) => s + n_(j[k]), 0);
  // The Social Security limit is per person; only two or more employers pass it.
  const excessSS = ['me', 'spouse'].reduce((t, who) => {
    const own = jobs.filter(j => j.owner === who);
    return t + (own.length > 1 ? Math.max(0, own.reduce((s, j) => s + j.ssTax, 0) - wageBase * FICA_SS_RATE) : 0);
  }, 0);

  // 1099s and 1098s add to what is typed under Everything else.
  const form = (type, key, only) => (cy.forms || []).filter(f => f.type === type && (!only || only(f)))
    .reduce((s, f) => s + n_((f.boxes || {})[key]), 0);
  const isIRA = (f) => f.kind === 'ira', isPlan = (f) => f.kind !== 'ira' && f.kind !== 'pension', isEmployer = (f) => f.kind !== 'ira';
  const ded = cy.deductions || { mode: 'auto' };
  const credits = cy.credits || {};

  return {
    taxYear,
    filingStatus: pi.filingStatus || 'married_joint',
    state: pi.state || 'None',
    inflationRate: pi.inflationRate ?? 0.03,
    people: [
      { age: ageInTaxYear(pi, 'me', taxYear) },
      ...(pi.filingStatus === 'married_joint' ? [{ age: ageInTaxYear(pi, 'spouse', taxYear) }] : []),
    ],
    w2: {
      wages: sum('wages'),
      federalWithheld: sum('federal'),
      stateWithheld: sum('state'),
      socialSecurityWages: sum('ssWages'),
      medicareWages: sum('medicareWages'),
      additionalMedicareWithheld: sum('extraMedicare'),
      excessSocialSecurity: excessSS,
      ficaWithheld: sum('ssTax') + sum('medicareWages') * FICA_MEDICARE_RATE + sum('extraMedicare'),
      stateWageDifference: sum('stateWages') - sum('wages'),
      localTax: sum('local'),
    },
    income: {
      taxableInterest: n_(other.taxableInterest) + form('1099int', 'interest') + form('1099int', 'usBonds'),
      taxExemptInterest: n_(other.taxExemptInterest) + form('1099int', 'taxExempt') + form('1099div', 'taxExempt'),
      usBondInterest: form('1099int', 'usBonds'),
      ordinaryDividends: n_(other.ordinaryDividends) + form('1099div', 'ordinary'),
      qualifiedDividends: n_(other.qualifiedDividends) + form('1099div', 'qualified'),
      reitDividends: form('1099div', 'reit'),
      shortTermGain: n_(other.shortTermGain) + form('1099b', 'shortTerm'),
      longTermGain: n_(other.longTermGain) + form('1099b', 'longTerm') + form('1099div', 'capitalGain'),
      shortTermLossCarryforward: n_(other.shortTermLossCarryforward),
      longTermLossCarryforward: n_(other.longTermLossCarryforward),
      iraDistributions: n_(other.iraDistributions) + (cy.forms || []).filter(f => f.type === '1099r' && isIRA(f))
        .reduce((s, f) => s + Math.max(0, n_((f.boxes || {}).taxable) - n_((f.boxes || {}).afterTax)), 0),
      pensions: n_(other.pensions) + form('1099r', 'taxable', isEmployer),
      planDistributions: form('1099r', 'taxable', isPlan),
      socialSecurityBenefits: n_(other.socialSecurityBenefits) + form('ssa1099', 'benefits'),
      otherIncome: n_(other.otherIncome),
      federalWithheld: (cy.forms || []).reduce((s, f) => s + n_((f.boxes || {}).federalWithheld), 0),
      stateWithheld: (cy.forms || []).reduce((s, f) => s + n_((f.boxes || {}).stateWithheld), 0),
    },
    k1s: cy.k1s || [],
    adjustments: {
      // A cafeteria-plan HSA already came out of Box 1, so deducting it again on
      // Schedule 1 would double-count it. Only direct (non-payroll)
      // contributions are an above-the-line deduction.
      hsaDeduction: n_((cy.adjustments || {}).hsaDirectContribution),
      deductibleIRA: n_((cy.adjustments || {}).deductibleIRA),
      studentLoanInterest: n_((cy.adjustments || {}).studentLoanInterest),
      educator: n_((cy.adjustments || {}).educator),
      stateCollegeSavings: n_((cy.adjustments || {}).stateCollegeSavings),
      other: n_((cy.adjustments || {}).other) + form('1099int', 'penalty'),
    },
    deductions: { ...ded,
      mortgageInterest: n_(ded.mortgageInterest) + form('1098', 'interest') + form('1098', 'points'),
      propertyTax: n_(ded.propertyTax) + form('1098', 'propertyTax') },
    credits: { ...credits, foreignTax: n_(credits.foreignTax) + form('1099div', 'foreignTax') + form('1099int', 'foreignTax') },
    payments: {
      estimatedFederal: (cy.estimatedPayments || {}).federal || [],
      estimatedState: (cy.estimatedPayments || {}).state || [],
    },
    priorYear: cy.priorYearReturn || {},
    _payroll: payroll,
  };
};

// ── Traditional vs. Roth for the REMAINING pay periods ───────────────────────
// Prices the decision that is still open: reallocating the deferrals that have
// not happened yet. Compares the measured marginal rate today — which picks up
// NIIT, the SALT phaseout and the §199A phase-in, none of which are in a bracket
// table — against the rate the money is expected to face on withdrawal.
//
// `futureMarginalRate` comes from the long-range projection; the caller supplies
// it because this function must stay pure.
const compareTraditionalVsRoth = (cy, pi, futureMarginalRate, opts = {}) => {
  const base = buildTaxSituation(cy, pi, opts);
  const shiftAmount = opts.shiftAmount ?? 1000;

  // Moving a dollar from Roth to traditional lowers Box 1 and nothing else —
  // FICA is untouched either way, which is why the comparison is against the
  // future INCOME-tax rate alone and not against a combined rate.
  const toTraditional = { ...base, w2: { ...base.w2, wages: n_(base.w2.wages) - shiftAmount } };

  const a = computeTaxReturn(base);
  const b = computeTaxReturn(toTraditional);
  const fedSaved = a.lines['24'].amount - b.lines['24'].amount;
  const stateSaved = a.state.tax - b.state.tax;
  const savedNow = fedSaved + stateSaved;
  const rateNow = shiftAmount > 0 ? savedNow / shiftAmount : 0;
  const rateLater = n_(futureMarginalRate);

  return {
    shiftAmount,
    marginalRateNow: rateNow,
    federalRateNow: shiftAmount > 0 ? fedSaved / shiftAmount : 0,
    stateRateNow: shiftAmount > 0 ? stateSaved / shiftAmount : 0,
    taxSavedNow: savedNow,
    projectedRateAtWithdrawal: rateLater,
    // Traditional wins when the rate avoided now exceeds the rate paid later.
    favors: rateNow > rateLater ? 'traditional' : (rateNow < rateLater ? 'roth' : 'neutral'),
    advantagePerDollar: rateNow - rateLater,
    // What each component of the saving is, so a surprising rate is explainable.
    components: {
      bracket: b.lines['16'].amount - a.lines['16'].amount,
      niit: b.schedules.two.niit - a.schedules.two.niit,
      qbi: b.qbi.deduction - a.qbi.deduction,
      deduction: b.lines['12'].amount - a.lines['12'].amount,
      state: -stateSaved,
    },
    deferralRoom: base._payroll.map(p => ({
      owner: p.row.owner, employer: p.row.employerLabel,
      roomRemaining: p.projected.deferral.roomRemaining,
      cap: p.projected.deferral.cap,
      projectedTotal: p.projected.deferral.projectedTotal,
      cappedByLimit: p.projected.deferral.cappedByLimit,
    })),
    equalCost: equalCostDeferral({
      base, shiftAmount, rateNow, rateLater, pi, opts,
    }),
  };
};

// ── THE SAME MONEY OUT OF POCKET ─────────────────────────────────────────────
// The rate comparison above is right about what it measures and silent about
// what it leaves out. A $1,000 Roth deferral costs $1,000 of this year's
// spendable pay. A $1,000 traditional deferral costs less, because it also cuts
// the tax bill — so the two are not the same decision, and comparing them as
// though they were quietly credits the traditional side with money it never
// asked the saver to give up.
//
// Putting them on equal footing means the traditional saver invests the tax
// saving instead of spending it. That side account is a TAXABLE brokerage: it
// pays tax on dividends every year along the way and capital-gains tax when it
// is sold. Under a frictionless side account the algebra collapses back to
// "compare the two rates" exactly — which is why the simple rule is usually
// taught. The friction is the whole content of this function.
//
// Two consequences worth stating plainly, because neither is obvious:
//
//   The break-even future rate is NOT this year's rate. It is this year's rate
//   discounted by how much of the market return the side account concedes to
//   tax drag. Traditional therefore needs the future rate to be lower than the
//   naive comparison implies, and the gap widens the longer the horizon.
//
//   At the 402(g) cap the argument flips hardest. The cap limits the
//   CONTRIBUTION, not the cost, so at the cap the traditional saver cannot
//   shelter the tax saving at all — it has nowhere to go but a taxable account.
//   A Roth dollar at the cap therefore buys strictly more sheltered space than a
//   traditional dollar, and Roth can win even when the two tax rates are equal.
//
// This models the DISCIPLINED case. A saver who takes the traditional deduction
// and spends the difference is not running this comparison at all, and the
// caller is told so rather than left to assume the side account exists.
const equalCostDeferral = ({ base, shiftAmount, rateNow, rateLater, pi = {}, opts = {} }) => {
  const years = Math.max(0, opts.years ?? Math.max(0,
    (pi.myRetirementAge || 65) - (pi.myAge || 0)));
  const growthRate = opts.growthRate ?? (pi.expectedReturn ?? 0.07);

  // The drag is MEASURED, not assumed: probe the plan's own return with an extra
  // dollar of qualified dividends and read what it actually costs. That picks up
  // NIIT and any phaseout the dividend drags along, which a flat 15% would miss
  // — and for exactly the high earner most likely to be asking this question,
  // NIIT is 3.8 points of the answer.
  const divProbe = marginalRateOn(base, 1000, (sit, d) => ({
    ...sit,
    income: { ...(sit.income || {}),
      ordinaryDividends: n_((sit.income || {}).ordinaryDividends) + d,
      qualifiedDividends: n_((sit.income || {}).qualifiedDividends) + d },
  }));
  const dividendTaxRate = Math.max(0, Math.min(1, divProbe.combined));
  const capGainsTaxRate = opts.capGainsTaxRate ?? dividendTaxRate;
  const dividendYield = opts.dividendYield ?? 0.02;

  const gross = Math.pow(1 + growthRate, years);
  const side = taxableGrowthFactor({ years, growthRate, dividendYield,
                                     dividendTaxRate, capGainsTaxRate,
                                     costBasisFraction: 1 });
  // How much of the gross return survives the side account's own taxes. 1.0
  // would mean a frictionless account, where this whole adjustment vanishes.
  const dragFactor = gross > 0 ? side.afterTaxValue / gross : 1;

  const outOfPocketRoth = shiftAmount;
  const outOfPocketTraditional = shiftAmount * (1 - rateNow);
  const sideAccountAnnual = shiftAmount * rateNow;   // what must actually be invested

  const rothFinal = shiftAmount * gross;
  const traditionalSheltered = shiftAmount * gross * (1 - rateLater);
  const traditionalSide = sideAccountAnnual * side.afterTaxValue;
  const traditionalFinal = traditionalSheltered + traditionalSide;

  // Traditional wins iff rateNow * dragFactor > rateLater. Stating it as a
  // break-even rate makes the discount visible instead of leaving it inside a
  // comparison of two big numbers.
  const breakEvenRateLater = rateNow * dragFactor;

  return {
    years, growthRate, dividendYield, dividendTaxRate, capGainsTaxRate,
    // The out-of-pocket figures the whole adjustment exists to expose.
    outOfPocketRoth, outOfPocketTraditional,
    outOfPocketDifference: outOfPocketRoth - outOfPocketTraditional,
    sideAccountAnnual,
    // Terminal after-tax value of one year's contribution, same cost either way.
    rothFinal, traditionalFinal, traditionalSheltered, traditionalSide,
    advantage: traditionalFinal - rothFinal,
    dragFactor,
    breakEvenRateLater,
    favors: traditionalFinal > rothFinal ? 'traditional'
          : (traditionalFinal < rothFinal ? 'roth' : 'neutral'),
    // Whether accounting for the side account changed the answer the rate
    // comparison alone would have given. This is the reason to show it at all.
    flipsVerdict: (rateNow > rateLater) !== (traditionalFinal > rothFinal),
  };
};


// ── EVERY THRESHOLD A YEAR CAN CROSS ─────────────────────────────────────────
// A year's tax is not a smooth function of income. It is a smooth function with
// a dozen edges cut into it, and the edges are measured on FOUR DIFFERENT BASES:
//
//   provisional income  Social Security taxability (§86)
//   MAGI                IRMAA, NIIT, the senior deduction, the SALT cap
//   taxable income      ordinary brackets, LTCG rates, §199A
//   wages               additional Medicare
//
// That is the whole reason this table is worth building. "Am I near a cliff?"
// cannot be answered by looking at one number, because the thresholds are not
// commensurable — the top of the 22% bracket and the first IRMAA edge are not
// even measured on the same quantity, so neither dominates the other and you
// have to check both.
//
// Returns one row per threshold with the year's own figure on the matching
// basis, the distance to the edge, and what crossing it costs. Sorted by
// distance so whatever binds first is at the top.
//
// `crossingCost` is the marginal cost of the FIRST dollar past the edge:
//   - a cliff (IRMAA, ACA) charges a lump sum for that dollar
//   - a phase-out (senior deduction, SALT, §199A) charges a rate on every
//     further dollar, so the figure is per-dollar and flagged as such
//   - a bracket edge simply raises the rate from there on
const taxBreakpoints = ({ row, pi = {}, numMedicareEligible = null } = {}) => {
  if (!row) return [];
  const fs = row.effectiveFilingStatus || row.filingStatus || pi.filingStatus || 'married_joint';
  const idx = (row.year || BASE_TAX_YEAR) - BASE_TAX_YEAR;
  const infl = pi.inflationRate ?? 0.03;
  // Chained CPI, as the IRS indexes the thresholds that index at all.
  const ix = (v) => v * Math.pow(1 + indexGrowth('chained', infl), idx);

  const magi = row.magi || 0;
  const agi = row.taxableIncome || 0;                  // the row's AGI, before deductions
  const preferential = (row.realizedCapitalGains || 0) + (row.brokerageDividends || 0);
  const taxable = Math.max(0, agi - (row.federalDeduction || 0));
  const ordinaryTaxable = Math.max(0, taxable - preferential);
  const ss = row.socialSecurity || 0;
  // §86 provisional income: everything else, plus half of benefits. Tax-exempt
  // interest belongs here too; the projection does not carry a muni figure, so
  // it is absent rather than assumed.
  const provisional = Math.max(0, (row.nonSSIncome || 0)) + ss / 2;
  const wages = row.earnedIncome || 0;

  const out = [];
  const add = (o) => {
    if (o.threshold === null || o.threshold === undefined || !Number.isFinite(o.threshold)) return;
    out.push({
      ...o,
      distance: o.threshold - o.current,
      crossed: o.current > o.threshold,
    });
  };

  // ── Social Security taxability (§86), on provisional income ──────────────
  {
    const t = SS_PROVISIONAL_THRESHOLDS[fs] || SS_PROVISIONAL_THRESHOLDS.married_joint;
    if (ss > 0 && t.max > 0) {
      const share = ss > 0 ? (row.taxableSS || 0) / ss : 0;
      add({ label: 'Social Security 50% taxable', basis: 'provisional income',
            threshold: t.base, current: provisional, kind: 'phase',
            note: 'Above this, up to half of benefits becomes taxable.',
            statutory: true });
      add({ label: 'Social Security 85% taxable', basis: 'provisional income',
            threshold: t.max, current: provisional, kind: 'phase',
            note: share >= 0.849
              ? 'Already at the 85% ceiling — further income adds no more taxable benefits.'
              : 'Above this, up to 85% of benefits becomes taxable.',
            atCeiling: share >= 0.849, statutory: true });
    }
  }

  // ── IRMAA, on MAGI, landing two years later ──────────────────────────────
  {
    const eligible = numMedicareEligible !== null ? numMedicareEligible : (row.age65Count || 0);
    const ir = publishedFor('irmaa', idx + IRMAA_TIER_LOOKBACK_YEARS, infl);
    const table = ir.table[fs]
      || ir.table[fs === 'head_of_household' ? 'single' : 'married_joint'];
    if (table) {
      for (let i = 0; i < table.length - 1; i++) {
        const edge = table[i].maxIncome * ir.factor;
        const step = ((table[i + 1].partB + table[i + 1].partD) - (table[i].partB + table[i].partD))
                   * 12 * Math.max(1, eligible || 1);
        add({ label: `IRMAA tier ${i + 1} begins`, basis: 'MAGI',
              threshold: edge, current: magi, kind: 'cliff',
              crossingCost: step, appliesAtAge: (row.myAge || 0) + IRMAA_TIER_LOOKBACK_YEARS,
              note: eligible > 0
                ? `Crossing by $1 costs ${Math.round(step).toLocaleString()} for the year, paid at age ${(row.myAge || 0) + 2}.`
                : `Would cost ${Math.round(step).toLocaleString()}/yr once on Medicare. This year's MAGI sets the premium two years out.`,
              inactive: eligible === 0 && (row.myAge || 0) + 2 < 65 });
      }
    }
  }

  // ── Net investment income tax (§1411), on MAGI. Never indexed. ───────────
  {
    const t = NIIT_THRESHOLDS[fs] || NIIT_THRESHOLDS.married_joint;
    const nii = preferential;
    add({ label: 'Net investment income tax (3.8%)', basis: 'MAGI',
          threshold: t, current: magi, kind: 'phase',
          crossingCostRate: 0.038,
          note: nii > 0
            ? 'Above this, 3.8% applies to the lesser of investment income or the excess.'
            : 'Above this, 3.8% would apply to any investment income. You have none this year.',
          statutory: true, inactive: nii <= 0 });
  }

  // ── Senior deduction phase-out (OBBBA §70103), on MAGI ───────────────────
  {
    const taxYear = row.year || BASE_TAX_YEAR;
    const age65 = row.age65OnReturn || row.age65Count || 0;
    if (age65 > 0 && taxYear >= SENIOR_DEDUCTION_FIRST_YEAR && taxYear <= SENIOR_DEDUCTION_LAST_YEAR) {
      // Statutory and NOT indexed — exactly what seniorDeduction applies. This
      // was indexed here, so 2027–28 showed a phase-out start the engine
      // did not use.
      const start = SENIOR_DEDUCTION_PHASEOUT_START[fs] ?? SENIOR_DEDUCTION_PHASEOUT_START.single;
      add({ label: 'Senior deduction starts phasing out', basis: 'MAGI',
            threshold: start, current: magi, kind: 'phase',
            crossingCostRate: SENIOR_DEDUCTION_PHASEOUT_RATE,
            note: `Above this you lose ${(SENIOR_DEDUCTION_PHASEOUT_RATE * 100).toFixed(0)}c of deduction per person per extra dollar — taxed at your bracket on top of the dollar itself.`,
            expires: SENIOR_DEDUCTION_LAST_YEAR });
    }
  }

  // ── SALT cap phase-down (OBBBA §70102), on MAGI ──────────────────────────
  {
    const sched = saltCapSchedule(row.year || BASE_TAX_YEAR, fs);
    if (Number.isFinite(sched.phaseoutStart)) {
      add({ label: 'SALT cap starts phasing down', basis: 'MAGI',
            threshold: sched.phaseoutStart, current: magi, kind: 'phase',
            crossingCostRate: SALT_PHASEOUT_RATE,
            note: `Above this the ${Math.round(sched.cap).toLocaleString()} cap falls 30c per dollar, to a floor of ${Math.round(sched.floor).toLocaleString()}. Only bites if you itemize.` });
    }
  }

  // ── Ordinary brackets, on taxable income ─────────────────────────────────
  {
    const brackets = bracketsFor(fs, idx, infl);
    brackets.forEach((b, i) => {
      if (b.max === Infinity) return;
      const next = brackets[i + 1];
      if (!next) return;
      add({ label: `${(next.rate * 100).toFixed(0)}% bracket begins`, basis: 'taxable income',
            threshold: b.max, current: ordinaryTaxable, kind: 'rate',
            crossingCostRate: next.rate - b.rate,
            note: `Rate goes from ${(b.rate * 100).toFixed(0)}% to ${(next.rate * 100).toFixed(0)}% from here on.` });
    });
  }

  // ── Long-term capital gains rates, on taxable income ─────────────────────
  {
    const cgy = publishedFor('capitalGains', idx, infl);
    const t = cgy.table[fs] || cgy.table.married_joint;
    const cgx = (v) => v * cgy.factor;
    add({ label: 'Capital gains 15% rate begins', basis: 'taxable income',
          threshold: cgx(t.zeroRate), current: taxable, kind: 'rate',
          crossingCostRate: 0.15,
          note: 'Below this, long-term gains and qualified dividends are taxed at 0%.',
          inactive: preferential <= 0 });
    add({ label: 'Capital gains 20% rate begins', basis: 'taxable income',
          threshold: cgx(t.fifteenRate), current: taxable, kind: 'rate',
          crossingCostRate: 0.05,
          note: 'Long-term gains go from 15% to 20% from here on.',
          inactive: preferential <= 0 });
  }

  // ── §199A threshold, on taxable income ───────────────────────────────────
  {
    const t = ix(QBI_THRESHOLD_2026[fs] ?? QBI_THRESHOLD_2026.married_joint);
    const range = ix(QBI_PHASEIN_RANGE_2026[fs] ?? QBI_PHASEIN_RANGE_2026.married_joint);
    add({ label: 'QBI deduction starts phasing down (§199A)', basis: 'taxable income',
          threshold: t, current: taxable, kind: 'phase',
          note: `Above this the W-2 wage limit phases in over ${Math.round(range).toLocaleString()}, and a service business loses the deduction entirely.`,
          inactive: true, onlyIf: 'you have qualified business income' });
  }

  // ── Additional Medicare tax, on wages ────────────────────────────────────
  {
    const t = FICA_ADDITIONAL_MEDICARE_THRESHOLD[fs] ?? FICA_ADDITIONAL_MEDICARE_THRESHOLD.married_joint;
    add({ label: 'Additional Medicare tax (0.9%)', basis: 'wages',
          threshold: t, current: wages, kind: 'phase',
          crossingCostRate: FICA_ADDITIONAL_MEDICARE_RATE,
          note: 'Applies to wages above this. Not indexed — the threshold has been the same since 2013.',
          statutory: true, inactive: wages <= 0 });
  }

  // ── ACA subsidy cliff, on MAGI, pre-65 only ──────────────────────────────
  if ((row.acaGrossPremium || 0) > 0 && row.acaFplPercent !== null && row.acaFplPercent !== undefined) {
    const fpl400 = row.acaFplPercent > 0 ? magi * (400 / row.acaFplPercent) : null;
    add({ label: 'ACA subsidy ends (400% FPL)', basis: 'MAGI',
          threshold: fpl400, current: magi, kind: 'cliff',
          crossingCost: row.acaSubsidy || 0,
          note: `Crossing forfeits this year's premium credit of ${Math.round(row.acaSubsidy || 0).toLocaleString()}.` });
  }

  // Nearest binding edge first; already-crossed ones after, most recent first.
  return out.sort((a, b) => {
    if (a.crossed !== b.crossed) return a.crossed ? 1 : -1;
    return a.crossed ? b.threshold - a.threshold : a.distance - b.distance;
  });
};


// ── WHAT THE NEXT DOLLAR COSTS, IN A PROJECTION YEAR ─────────────────────────
// conversionCostComponents answers this by differencing two whole projections,
// which is right for the simulator but far too expensive for a card that
// re-renders on a slider drag. This reconstructs the year's tax from the row and
// re-runs it with `probe` more ordinary income, so the answer costs a handful of
// arithmetic rather than a second 40-year projection.
//
// It is a DIFFERENCE, so the reconstruction only has to be consistent, not
// perfect: any bias in rebuilding the base cancels when the two are subtracted.
// `reconstructionError` is reported anyway — if the rebuilt base drifts far from
// the row's own federalTax the marginal figure deserves less trust, and hiding
// that would be worse than not offering the figure.
//
// The components are the same five that make a marginal rate exceed a bracket:
// the bracket itself, Social Security dragged into taxability, the senior
// deduction phasing out, preferential gains being re-rated or NIIT switching on,
// and state. IRMAA is added separately because it is a cliff two years out
// rather than a rate on this dollar.
// A NEGATIVE probe asks the mirror-image question — what the LAST dollar of
// income is worth removing — which is the rate a traditional deferral actually
// saves. The two differ at a bracket edge, and the deferral decision lives
// exactly at bracket edges, so approximating one with the other would be wrong
// in the only place the answer is close.
const marginalCostOfNextDollar = ({ row, pi = {}, probe = 1000, numMedicareEligible = null } = {}) => {
  if (!row || !probe || !Number.isFinite(probe)) return null;
  const fs = row.effectiveFilingStatus || row.filingStatus || pi.filingStatus || 'married_joint';
  const idx = (row.year || BASE_TAX_YEAR) - BASE_TAX_YEAR;
  const infl = pi.inflationRate ?? 0.03;
  const taxYear = row.year || BASE_TAX_YEAR;

  const ss = row.socialSecurity || 0;
  const preTaxDeduction = row.preTaxDeduction || 0;
  const preferential = (row.realizedCapitalGains || 0) + (row.brokerageDividends || 0);
  const age65Count = row.age65Count || 0;
  // Eligibility has to be judged in the year the surcharge LANDS, not this one.
  // The cost was already priced two years out at that year's thresholds, but the
  // gate asked "is anyone 65 now" — so at 63 and 64, the two years whose income
  // first reaches Medicare, it returned zero. Those are precisely the years a
  // conversion or withdrawal decision is still open, and the card reported them
  // as free.
  const lookback = IRMAA_TIER_LOOKBACK_YEARS;
  const eligibleWhenCharged = [row.myAge, row.spouseAge]
    .filter(a => Number.isFinite(a) && a > 0)
    .filter(a => a + lookback >= 65).length;
  const eligible = numMedicareEligible !== null ? numMedicareEligible
    : Math.max(age65Count, eligibleWhenCharged);
  // Derived from AGI rather than read from row.nonSSIncome. That field is the
  // pre-withdrawal figure — on a retired year it reads 0 while AGI is $193,347,
  // because the withdrawals that make up the year's income are added later in
  // the loop. Using it put the rebuilt base $127,047 low, which drove taxable SS
  // to 4.5% instead of 85% and made the marginal rate come out at 0.0%. AGI
  // minus taxable SS is the post-withdrawal non-SS income by construction.
  const baseNonSS = (row.taxableIncome || 0) - (row.taxableSS || 0);

  // Rebuild the year at a given extra amount of ORDINARY income.
  const at = (extra) => {
    const nonSS = baseNonSS + extra;
    const taxableSS = calculateSocialSecurityTaxableAmount(ss, nonSS, fs);
    const agi = nonSS + taxableSS;
    const magi = agi + preTaxDeduction;
    const deduction = getFederalDeduction(fs, idx, infl, { age65Count, taxYear, magi });
    const ordinaryBase = Math.max(0, agi - preferential);
    const ordinaryTaxable = Math.max(0, ordinaryBase - deduction);
    const unusedDeduction = Math.max(0, deduction - ordinaryBase);
    const taxableGains = Math.max(0, preferential - unusedDeduction);
    const ordinaryTax = federalTaxOnTaxableIncome(ordinaryTaxable, fs, idx, infl);
    const gainsTax = calculateCapitalGainsTax(taxableGains, ordinaryTaxable + taxableGains, fs, idx, infl);
    const niit = calculateNIIT(preferential, magi, fs);
    const stateTax = calculateStateTax(agi, pi.state || 'None', fs, idx, infl, taxableSS,
      row.pension || 0, { totalSS: ss, primaryAge: row.myAge || 0, spouseAge: row.spouseAge || 0 });
    // The surcharge this dollar triggers TWO YEARS out, priced at that year's
    // thresholds — the same convention the conversion solver uses.
    const irmaa = eligible > 0
      ? calculateIRMAASurcharge(magi, fs, idx + IRMAA_TIER_LOOKBACK_YEARS, infl, eligible).totalSurcharge
      : 0;
    return { taxableSS, agi, magi, deduction, ordinaryTaxable, ordinaryTax, gainsTax, niit, stateTax, irmaa,
             federal: ordinaryTax + gainsTax + niit };
  };

  const a = at(0), b = at(probe);
  const per = (v) => v / probe;

  // Attribute the federal move by adding one effect at a time, exactly as
  // conversionCostComponents does, so the two readouts explain a rate the same
  // way rather than in two different vocabularies.
  const T = (x) => federalTaxOnTaxableIncome(x, fs, idx, infl);
  const ordBase = Math.max(0, a.agi - preferential - a.deduction);
  const ssExtra = b.taxableSS - a.taxableSS;
  const deductionLost = a.deduction - b.deduction;
  const bracketCost = T(ordBase + probe) - T(ordBase);
  const ssCost = T(ordBase + probe + ssExtra) - T(ordBase + probe);
  const deductionCost = T(ordBase + probe + ssExtra + deductionLost) - T(ordBase + probe + ssExtra);
  const preferentialCost = (b.federal - a.federal) - bracketCost - ssCost - deductionCost;

  const stateCost = b.stateTax - a.stateTax;
  const irmaaCost = b.irmaa - a.irmaa;
  const total = (b.federal - a.federal) + stateCost + irmaaCost;

  return {
    probe,
    // How far the rebuilt base sits from the engine's own figure for the year.
    reconstructionError: (row.federalOrdinaryTax !== undefined && row.capitalGainsTax !== undefined)
      ? a.federal - ((row.federalOrdinaryTax || 0) + (row.capitalGainsTax || 0) + (row.niitTax || 0))
      : null,
    totalCost: total,
    rate: per(total),
    federalRate: per(b.federal - a.federal),
    stateRate: per(stateCost),
    irmaaRate: per(irmaaCost),
    components: {
      bracket: bracketCost,
      ssTorpedo: ssCost,
      deductionPhaseout: deductionCost,
      preferential: preferentialCost,
      state: stateCost,
      irmaa: irmaaCost,
    },
    ratePoints: {
      bracket: per(bracketCost),
      ssTorpedo: per(ssCost),
      deductionPhaseout: per(deductionCost),
      preferential: per(preferentialCost),
      state: per(stateCost),
      irmaa: per(irmaaCost),
    },
    detail: {
      ssMadeTaxable: ssExtra,
      ssTaxableShareBefore: ss > 0 ? a.taxableSS / ss : null,
      ssTaxableShareAfter: ss > 0 ? b.taxableSS / ss : null,
      deductionLost,
      // Whether this dollar actually crossed an IRMAA edge, which is what makes
      // the rate spike rather than merely rise.
      crossedIrmaaEdge: irmaaCost > 0,
    },
    // The nearest edges, so "why is it that high" and "how much room is left"
    // are answered by the same card.
    nextThresholds: taxBreakpoints({ row, pi, numMedicareEligible: eligible })
      .filter(t => !t.crossed && !t.inactive)
      .slice(0, 3),
  };
};


// ── THE SURVIVOR'S TAX BILL ──────────────────────────────────────────────────
// When the first spouse dies, the survivor files jointly for that year and as a
// SINGLE filer from the next one. Every threshold that governs their tax roughly
// halves at once — bracket edges, the standard deduction, the IRMAA tiers, the
// NIIT floor — while income barely falls, because they keep the larger Social
// Security benefit (losing only the smaller) and the entire portfolio.
//
// The result is routinely two brackets and an IRMAA tier higher for a household
// whose SPENDING has just gone down. It is the most under-discussed risk in
// retirement tax, and the projection already carries everything needed to price
// it — the engine switches effectiveFilingStatus on death, but nothing has ever
// shown a reader what that switch costs.
//
// Computed from ONE row rather than a second projection, by re-running the same
// year's income through the single-filer schedules. Two figures are produced and
// they answer different questions:
//
//   filingStatusOnly  the same income taxed as single. Isolates the structural
//                     penalty — what the halved thresholds cost, holding income
//                     fixed. This is the number that surprises people.
//   survivorRealistic the same year with the smaller Social Security benefit
//                     gone as well, which is what actually happens.
// Which Social Security benefit the household loses at the first death. The
// survivor receives the GREATER of their own benefit or the deceased's, so the
// household loses the smaller of the two — and loses nothing at all if only one
// person has claimed, because the survivor steps up to the deceased's benefit if
// that is the larger one. A person who has not started (or has stopped) counts
// as zero, which makes that case fall out of the same min().
const survivorSSLoss = (streams, row) => {
  if (!Array.isArray(streams) || !row) return null;
  const yearsFromNow = row.yearsFromNow ?? 0;
  const at = owner => (streams || [])
    .filter(s => s && s.type === 'social_security' && s.owner === owner)
    .reduce((sum, s) => sum + streamAmountAtAge(s, owner === 'me' ? row.myAge : row.spouseAge, yearsFromNow), 0);
  const mine = at('me');
  const theirs = at('spouse');
  // A year before either benefit starts loses nothing — that is a known 0, not a
  // missing answer, and returning null there would have the caller announce a
  // 50/50 guess it never made. Null is reserved for a plan carrying no Social
  // Security streams at all, where the split is genuinely unknown.
  if (mine <= 0 && theirs <= 0) {
    return streams.some(x => x && x.type === 'social_security') ? 0 : null;
  }
  return Math.min(mine, theirs);
};

const survivorTaxComparison = ({ row, pi = {}, smallerSSBenefit = null, streams = null } = {}) => {
  if (!row) return null;
  const idx = (row.year || BASE_TAX_YEAR) - BASE_TAX_YEAR;
  const infl = pi.inflationRate ?? 0.03;
  const state = pi.state || 'None';

  // Only meaningful for a couple. A single filer has no survivor transition.
  const jointStatus = row.effectiveFilingStatus || row.filingStatus || pi.filingStatus;
  if (jointStatus !== 'married_joint') return null;

  const ss = row.socialSecurity || 0;
  const preferential = (row.realizedCapitalGains || 0) + (row.brokerageDividends || 0);
  const preTaxDeduction = row.preTaxDeduction || 0;
  const nonSSBase = (row.taxableIncome || 0) - (row.taxableSS || 0);
  const pension = row.pension || 0;

  // One 65+ person instead of two, and one Medicare premium instead of two.
  const survivorAge65 = Math.min(1, row.age65Count || 0);
  const jointAge65 = row.age65Count || 0;

  const priceYear = (filingStatus, nonSS, ssAmount, age65Count, medicareCount) => {
    const taxableSS = calculateSocialSecurityTaxableAmount(ssAmount, nonSS, filingStatus);
    const agi = nonSS + taxableSS;
    const magi = agi + preTaxDeduction;
    const deduction = getFederalDeduction(filingStatus, idx, infl,
      { age65Count, taxYear: row.year || BASE_TAX_YEAR, magi });
    const ordinaryBase = Math.max(0, agi - preferential);
    const ordinaryTaxable = Math.max(0, ordinaryBase - deduction);
    const unused = Math.max(0, deduction - ordinaryBase);
    const taxableGains = Math.max(0, preferential - unused);
    const federal = federalTaxOnTaxableIncome(ordinaryTaxable, filingStatus, idx, infl)
      + calculateCapitalGainsTax(taxableGains, ordinaryTaxable + taxableGains, filingStatus, idx, infl)
      + calculateNIIT(preferential, magi, filingStatus);
    const stateTax = calculateStateTax(agi, state, filingStatus, idx, infl, taxableSS, pension,
      { totalSS: ssAmount, primaryAge: row.myAge || 0, spouseAge: row.spouseAge || 0 });
    // IRMAA is per person, so a survivor pays one surcharge rather than two —
    // but against thresholds that have halved, which usually more than cancels
    // the saving.
    const irmaa = medicareCount > 0
      ? calculateIRMAASurcharge(magi, filingStatus, idx, infl, medicareCount).totalSurcharge
      : 0;
    return {
      filingStatus, nonSS, taxableSS, agi, magi, deduction, ordinaryTaxable,
      federal, stateTax, irmaa,
      total: federal + stateTax + irmaa,
      bracket: topMarginalBracket(ordinaryTaxable, filingStatus, idx, infl),
      irmaaTier: medicareCount > 0 ? calculateIRMAA(magi, filingStatus, idx, infl).tier : null,
    };
  };

  const joint = priceYear('married_joint', nonSSBase, ss, jointAge65, jointAge65);
  const filingStatusOnly = priceYear('single', nonSSBase, ss, survivorAge65, Math.min(1, jointAge65));

  // The realistic case: the survivor keeps the LARGER benefit. Without a split
  // the engine can only estimate — a 50/50 household loses half, which is the
  // most favourable assumption, so it is stated rather than hidden.
  const derivedLoss = smallerSSBenefit !== null ? null : survivorSSLoss(streams, row);
  const lostSS = smallerSSBenefit !== null ? smallerSSBenefit
    : (derivedLoss !== null ? Math.min(derivedLoss, ss) : ss * 0.5);
  const survivorRealistic = priceYear('single', nonSSBase, Math.max(0, ss - lostSS),
    survivorAge65, Math.min(1, jointAge65));

  return {
    year: row.year, myAge: row.myAge,
    joint, filingStatusOnly, survivorRealistic,
    lostSS,
    // True only when neither an explicit split nor the income streams could
    // supply one, i.e. the 50/50 fallback is in play and the figure is soft.
    lostSSAssumed: smallerSSBenefit === null && derivedLoss === null,
    // What the halved thresholds cost, holding income fixed. The headline.
    filingPenalty: filingStatusOnly.total - joint.total,
    // What the survivor actually faces: the penalty net of the income they lost.
    realisticDelta: survivorRealistic.total - joint.total,
    bracketJumped: filingStatusOnly.bracket > joint.bracket,
    irmaaTierJumped: filingStatusOnly.irmaaTier !== null && joint.irmaaTier !== null
      && filingStatusOnly.irmaaTier > joint.irmaaTier,
  };
};


// ── BREAK-EVEN TAX RATE (BETR) ───────────────────────────────────────────────
// Vanguard's 2025 research paper "A 'BETR' approach to Roth conversions"
// (Passman, Wong, Dickson) makes one correction that is genuinely important and
// one claim that is not safe to lean on.
//
// THE CORRECTION. The folk rule — "convert if your future rate will be higher
// than today's" — is wrong whenever the conversion tax is paid from OUTSIDE the
// IRA. Paying from a taxable account shrinks a tax-DRAGGED asset to grow a
// tax-FREE one, and that swap is worth something on its own, independent of any
// rate arbitrage. So the future rate at which converting breaks even sits BELOW
// today's rate, and a conversion can win even if the future rate falls.
//
//   Convert, tax paid from taxable:   C·g                     (Roth, tax-free)
//   Don't convert:                    C·g·(1−T₂) + C·T₁·G     (IRA, plus the
//                                                              taxable dollars
//                                                              never spent)
//   Setting them equal:               BETR = T₁ · (G / g)
//
// where g is tax-free growth over the horizon and G is what the same dollar
// earns in a taxable account after annual dividend tax and the capital-gains
// tax due on sale. G < g whenever returns are positive, so BETR < T₁ always,
// and the gap widens with the horizon and with how tax-inefficient the taxable
// account is.
//
// Pay the tax from the IRA instead and the arithmetic collapses: only (1−T₁) of
// each dollar reaches the Roth, and the break-even is exactly T₁. Nothing is
// gained but rate arbitrage. That single contrast is the most decision-relevant
// thing in the paper, and it is why this function reports both.
//
// THE CLAIM NOT TO LEAN ON. BETR is presented as a precise threshold, but every
// input is an estimate: one future tax rate standing in for decades of
// withdrawals across many brackets, a horizon that in practice means "until the
// second death, plus the heirs' ten years", and a tax-drag figure that swings
// the answer by points depending on assumed turnover and dividend yield. A
// precise-looking number assembled from vague inputs invites more confidence
// than it has earned.
//
// Two things follow, and both are implemented here rather than argued about.
// First, every input is taken from the PLAN — its own growth rates, dividend
// yield, cost basis, state and filing status — instead of being asked for
// again. Second, BETR is reported as a FLOOR, not a threshold: it prices only
// the bracket, while the same conversion in this engine also moves IRMAA, the
// taxability of Social Security, NIIT and deduction phaseouts. `betrAllIn`
// substitutes the conversion's true measured cost per dollar for the bracket,
// and it is always the higher, more honest bar.
//
// The definitive answer to "where should the conversion tax come from" is not
// this formula at all — it is running the plan both ways, which the caller can
// do and this function cannot.

// What one dollar in a taxable account is worth after `years`, net of tax on
// dividends along the way and capital-gains tax on the sale at the end.
// Looped rather than closed-form because basis has to be tracked: reinvested
// dividends have already been taxed and add basis, which a single (1+r)^n term
// silently forgets — overstating the final gain and the drag with it.
const taxableGrowthFactor = ({ years, growthRate, dividendYield = 0.02,
                               dividendTaxRate = 0.15, capGainsTaxRate = 0.15,
                               costBasisFraction = 1 } = {}) => {
  const n = Math.max(0, Math.round(years || 0));
  const r = growthRate || 0;
  const d = Math.max(0, dividendYield);
  let value = 1;
  let basis = Math.max(0, Math.min(1, costBasisFraction));
  for (let y = 0; y < n; y++) {
    const dividends = value * d;
    const afterTaxDividends = dividends * (1 - dividendTaxRate);
    const appreciation = value * (r - d);
    value = value + appreciation + afterTaxDividends;
    // Reinvested dividends were taxed on the way in, so they are basis.
    basis += afterTaxDividends;
  }
  const gain = Math.max(0, value - basis);
  return { grossValue: value, basis, afterTaxValue: value - gain * capGainsTaxRate };
};

// BETR stated on the axis the whole result actually turns on: the NET return the
// taxable account earns after its own tax drag. This is Vanguard's own arithmetic
// — their published figure is FV_traditional minus FV_of_the_tax_payment, over
// FV_traditional — restated so the assumption doing the work is the visible input
// rather than something buried behind a dividend yield.
//
// It is worth being blunt about how much work that one number does. In the
// paper's own case study Jill's tax payment is assumed to merely double over 20
// years: a 3.53% net return against a 6% gross, i.e. 41% of the return conceded
// to drag. Move it to 5% — still a full point of drag, and unremarkable for
// anyone using tax-managed funds or harvesting losses — and her BETR goes from
// 23.3% to 31.0%, reversing the recommendation outright. The paper's own text
// concedes the input is a plug ("you can use your preferred rate of return
// assumption"), and it enters early enough that the output still looks derived.
const betrFromNetReturn = ({ conversionRate, years, growthRate = 0.07, netReturn } = {}) => {
  if (!(conversionRate > 0) || !(years >= 0) || netReturn === undefined || netReturn === null) return null;
  const n = Math.max(0, Math.round(years));
  const g = Math.pow(1 + (growthRate || 0), n);
  if (!(g > 0)) return null;
  return conversionRate * (Math.pow(1 + netReturn, n) / g);
};

// The band, not the point. Issue four of the critique is that a 0.7-percentage-
// point gap between two estimates is presented as an answer; the honest reply is
// to show the whole range the assumption can plausibly take and let the reader
// see whether the verdict survives it. `flipsInsideBand` is the alarm: it means
// the recommendation reverses somewhere inside assumptions no one could rule out.
const betrSensitivity = ({ conversionRate, years, growthRate = 0.07,
                           expectedFutureRate = null, dragPoints = [0.25, 0.5, 0.75, 1, 1.5, 2, 2.5],
                           planNetReturn = null } = {}) => {
  if (!(conversionRate > 0) || !(years >= 0)) return null;
  const band = dragPoints
    .map(pts => {
      const netReturn = growthRate - pts / 100;
      return { dragPoints: pts, netReturn,
               dragShare: growthRate > 0 ? (pts / 100) / growthRate : 0,
               betr: betrFromNetReturn({ conversionRate, years, growthRate, netReturn }) };
    })
    .filter(r => r.netReturn > -1 && r.betr !== null);
  const values = band.map(r => r.betr);
  const out = {
    band, low: Math.min(...values), high: Math.max(...values),
    // Where the plan's own modelled drag actually sits inside that band.
    planNetReturn,
    planBetr: planNetReturn === null ? null
      : betrFromNetReturn({ conversionRate, years, growthRate, netReturn: planNetReturn }),
    expectedFutureRate, flipsInsideBand: false, flipNetReturn: null,
  };
  if (expectedFutureRate !== null && expectedFutureRate > 0) {
    out.flipsInsideBand = out.low < expectedFutureRate && out.high > expectedFutureRate;
    // The exact net return at which the verdict reverses. Solvable in closed
    // form: BETR = T1·(1+x)^n / (1+g)^n, set equal to the expected future rate.
    const n = Math.max(0, Math.round(years));
    if (n > 0 && conversionRate > 0) {
      const ratio = (expectedFutureRate / conversionRate) * Math.pow(1 + growthRate, n);
      if (ratio > 0) out.flipNetReturn = Math.pow(ratio, 1 / n) - 1;
    }
  }
  return out;
};

const breakEvenTaxRate = ({ conversionRate, years, growthRate = 0.07,
                            dividendYield = 0.02, dividendTaxRate = 0.15,
                            capGainsTaxRate = 0.15, costBasisFraction = 1,
                            allInCostRate = null } = {}) => {
  const t1 = conversionRate;
  if (!(t1 > 0) || !(years >= 0)) return null;
  const n = Math.max(0, Math.round(years));
  const taxFree = Math.pow(1 + (growthRate || 0), n);
  if (!(taxFree > 0)) return null;
  const taxable = taxableGrowthFactor({ years: n, growthRate, dividendYield,
                                        dividendTaxRate, capGainsTaxRate, costBasisFraction });
  const dragRatio = taxable.afterTaxValue / taxFree;

  return {
    years: n,
    // Paying from a taxable account: the break-even future rate sits BELOW the
    // rate paid to convert, by exactly the tax drag avoided.
    betrExternal: t1 * dragRatio,
    // Paying from the IRA: only (1 − t1) of each dollar ever reaches the Roth,
    // so the break-even is the conversion rate itself and nothing else is won.
    betrInternal: t1,
    // The same threshold measured against what the conversion ACTUALLY costs in
    // this plan — bracket plus IRMAA, plus the Social Security it drags into
    // tax, plus NIIT and any phaseouts. Always the higher bar, and the one a
    // decision should clear.
    betrAllIn: allInCostRate !== null && allInCostRate > 0 ? allInCostRate * dragRatio : null,
    allInCostRate,
    conversionRate: t1,
    dragRatio,
    taxFreeGrowth: taxFree,
    taxableGrowth: taxable.afterTaxValue,
    // How much of the case for converting comes from the funding choice alone
    // rather than from any bet on future rates.
    fundingAdvantage: t1 - t1 * dragRatio,
  };
};

// Lifetime tax, discounted to today. A nominal 30-year sum of tax paid is not a
// comparable number — a dollar of tax in 2056 is not a dollar of tax now, and a
// strategy that pays MORE tax later can easily be the cheaper one in present
// value. Discounting at the plan's own inflation rate states the total in today's
// purchasing power, which is the only basis on which "convert now and pay early"
// versus "defer and pay later" can be honestly compared.
const presentValueOfTaxes = (proj, { discountRate = 0.03, baseYear = null, retirementAge = 0 } = {}) => {
  if (!Array.isArray(proj) || proj.length === 0) return null;
  const y0 = baseYear !== null ? baseYear : proj[0].year;
  let nominal = 0, present = 0;
  proj.forEach(r => {
    if (r.myAge < retirementAge) { /* still counted — tax paid while working is real */ }
    const t = r.totalTax || 0;
    nominal += t;
    present += t / Math.pow(1 + discountRate, Math.max(0, (r.year || y0) - y0));
  });
  return { nominal: Math.round(nominal), present: Math.round(present), discountRate, baseYear: y0 };
};

// The personalInfo that converts a level `amount` every year of a window, with
// every other conversion mode cleared. Shared so the optimizer's "convert
// everything" candidate and the report's bookend are provably the same strategy
// rather than two hand-rolled ones that drift.
const convertEverythingPI = (pi, { startAge, endAge, amount }) => ({
  ...withoutRothConversions(pi),
  rothConversionPreTaxFloor: 0,
  rothConversionAmount: amount,
  rothConversionInflationAdjust: false,
  rothConversionStartAge: startAge,
  rothConversionEndAge: endAge,
  rothConversionTaxSource: pi.rothConversionTaxSource || 'withdrawal',
});

// The level annual conversion that just empties the pre-tax balance by the end
// of a window. Bisected rather than derived: balances grow, the conversion's own
// tax draw takes more out, and RMDs may already be running — no closed form
// survives all three. Returns null when there is nothing pre-tax to drain.
const levelConversionToDrain = (ctx, { startAge, endAge, steps = 14 } = {}) => {
  if (!ctx || !ctx.pi || !Array.isArray(ctx.accts)) return null;
  const preTaxNow = ctx.accts.filter(a => isPreTaxAccount(a.type))
    .reduce((sum, a) => sum + (a.balance || 0), 0);
  if (!(preTaxNow > 0)) return null;
  const drainedBy = (amount) => {
    const p = convertEverythingPI(ctx.pi, { startAge, endAge, amount });
    const proj = computeProjections(p, ctx.accts, ctx.streams, ctx.assetList || [],
      ctx.events || [], ctx.recurring || [], ctx.currentYear);
    const last = proj.find(r => r.myAge >= endAge) || proj[proj.length - 1];
    return (last.preTaxBalance || 0) <= 1;
  };
  let lo = 0, hi = Math.max(preTaxNow, 1) * 3;
  if (!drainedBy(hi)) hi *= 4;
  for (let i = 0; i < steps; i++) {
    const mid = (lo + hi) / 2;
    if (drainedBy(mid)) hi = mid; else lo = mid;
  }
  return hi;
};

// ── WHAT THE QCD IS ACTUALLY WORTH ───────────────────────────────────────────
// A qualified charitable distribution is the most tax-efficient gift a retiree
// over 70½ can make, and the app priced it at a bracket: qcd × marginal rate.
// That is the smallest part of what it does.
//
// The exclusion keeps the money out of AGI entirely, and AGI is the base for
// almost everything expensive downstream. The same dollar, taken as an ordinary
// distribution and given by cheque instead, would:
//   · be taxed at the marginal bracket, federal AND state
//   · drag more Social Security into tax through the §86 provisional-income test
//   · raise MAGI toward a Medicare surcharge tier — which lands TWO YEARS later
//   · count toward the §1411 net investment income tax threshold
//   · and, for a household taking the standard deduction, buy no deduction at
//     all in return, because the gift never appears on Schedule A
//
// That last point is the whole reason the QCD exists and is why a bracket-only
// figure is not merely incomplete but structurally wrong: it implicitly assumes
// the alternative is a deductible gift, when for most retirees the alternative
// is a gift that produces no tax benefit whatsoever.
//
// Measured by running the plan twice, identical but for the exclusion, so the
// answer carries every one of those effects plus the compounding difference the
// extra tax makes to the portfolio over the rest of the plan.
const qcdTaxSavings = (ctx) => {
  if (!ctx || !ctx.pi) return null;
  if (!((ctx.pi.charitableGivingPercent || 0) > 0)) return null;
  const run = (opts) => computeProjections(ctx.pi, ctx.accts, ctx.streams, ctx.assetList || [],
    ctx.events || [], ctx.recurring || [], ctx.currentYear, opts);
  const withQcd = run({});
  const totalQcd = withQcd.reduce((s, r) => s + (r.qcd || 0), 0);
  if (!(totalQcd > 0)) return null;
  const withoutQcd = run({ disableQCD: true });

  const infl = ctx.pi.inflationRate ?? 0.03;
  const y0 = withQcd[0] ? withQcd[0].year : BASE_TAX_YEAR;
  const real = (n, year) => (n || 0) / Math.pow(1 + infl, Math.max(0, year - y0));

  const years = [];
  let lifetimeTax = 0, lifetimeIrmaa = 0, lifetimeReal = 0;
  withQcd.forEach((r, i) => {
    const o = withoutQcd[i];
    if (!o || o.year !== r.year) return;
    const federal = (o.federalTax || 0) - (r.federalTax || 0);
    const state = (o.stateTax || 0) - (r.stateTax || 0);
    const irmaa = (o.irmaaSurcharge || 0) - (r.irmaaSurcharge || 0);
    const ssTaxed = (o.taxableSS || 0) - (r.taxableSS || 0);
    const saved = federal + state + irmaa;
    lifetimeTax += federal + state;
    lifetimeIrmaa += irmaa;
    lifetimeReal += real(saved, r.year);
    if ((r.qcd || 0) > 0 || Math.abs(saved) > 0.5) {
    years.push({
        year: r.year, myAge: r.myAge, qcd: Math.round(r.qcd || 0),
        federal: Math.round(federal), state: Math.round(state), irmaa: Math.round(irmaa),
        // Extra benefit dragged into tax by the same dollars, had they been an
        // ordinary distribution. Reported because it is the effect people are
        // most surprised by and the one a bracket cannot show.
        ssPulledIntoTax: Math.round(ssTaxed),
        saved: Math.round(saved),
        // Cents on the donated dollar. Routinely well above the bracket.
        ratePerDollar: (r.qcd || 0) > 0 ? saved / r.qcd : null,
      });
    }
  });

  const qcdYears = years.filter(y => y.qcd > 0);
  const lastWith = withQcd[withQcd.length - 1] || {};
  const lastWithout = withoutQcd[withoutQcd.length - 1] || {};
  return {
    years, qcdYears,
    totalQcd: Math.round(totalQcd),
    lifetimeTaxSaved: Math.round(lifetimeTax + lifetimeIrmaa),
    lifetimeIncomeTaxSaved: Math.round(lifetimeTax),
    lifetimeIrmaaSaved: Math.round(lifetimeIrmaa),
    lifetimeTaxSavedReal: Math.round(lifetimeReal),
    // Cents saved per dollar given, across the whole plan.
    blendedRate: totalQcd > 0 ? (lifetimeTax + lifetimeIrmaa) / totalQcd : null,
    // What the difference is worth by the end, compounding included — the extra
    // tax would have come out of the portfolio and stopped earning.
    endingPortfolioDelta: Math.round((lastWith.totalPortfolio || 0) - (lastWithout.totalPortfolio || 0)),
    firstQcdAge: qcdYears.length ? qcdYears[0].myAge : null,
    lastQcdAge: qcdYears.length ? qcdYears[qcdYears.length - 1].myAge : null,
  };
};

// ── THE "CONVERT EVERYTHING" BOOKEND ─────────────────────────────────────────
// Converting the whole pre-tax balance is worth analysing precisely because it
// is almost never right — it brackets the answer from the far side, the way
// "convert nothing" brackets it from the near side. What makes it interesting is
// that the arguments cut both ways and each one is separately measurable:
//
//   AGAINST                                  FOR
//   the QCD disappears with the balance      the Social Security torpedo ends
//   the low brackets go unused every year    the widow's-year penalty ends
//   a large tax bill is paid decades early   RMDs, and the IRMAA they cause, end
//
// A QCD needs an IRA to come out of: it is the only vehicle that moves money to
// charity without ever appearing in income, and at 70+ it is worth more than the
// same gift made from a taxable account by roughly the donor's marginal rate.
// Empty the IRA and that capacity is gone for life. The unused low brackets are
// the same argument in a different currency — the standard deduction plus the
// 10% and 12% bands are cheap ordinary income the household is entitled to fill
// every single year, and with no pre-tax balance there is nothing left to fill
// them with.
//
// Set against that, an empty pre-tax balance means provisional income never
// reaches the §86 thresholds, so Social Security stops being taxed; there is no
// ordinary income to be re-taxed at the compressed single-filer brackets after a
// death; and there are no required distributions at all.
//
// This runs the plan three ways and reports each effect separately rather than
// collapsing them into one verdict, because which of them dominates is entirely
// a fact about the household — how charitable they are, how large the benefit
// split is, how long both spouses live.
const convertEverythingAnalysis = (ctx, { steps = 14 } = {}) => {
  if (!ctx || !ctx.pi || !Array.isArray(ctx.accts)) return null;
  const pi = ctx.pi;
  const run = (p) => computeProjections(p, ctx.accts, ctx.streams, ctx.assetList || [],
    ctx.events || [], ctx.recurring || [], ctx.currentYear);

  const preTaxNow = ctx.accts.filter(a => isPreTaxAccount(a.type))
    .reduce((sum, a) => sum + (a.balance || 0), 0);
  if (!(preTaxNow > 0)) return null;

  const window = getDefaultRothConversionWindow(pi);
  const startAge = pi.rothConversionStartAge > 0 ? pi.rothConversionStartAge : window.startAge;
  const endAge = pi.rothConversionEndAge > 0 ? pi.rothConversionEndAge : window.endAge;
  const years = Math.max(1, endAge - startAge + 1);

  const base = { ...withoutRothConversions(pi), rothConversionPreTaxFloor: 0 };
  const hi = levelConversionToDrain(ctx, { startAge, endAge, steps });
  if (hi === null) return null;
  const allProj = run(convertEverythingPI(pi, { startAge, endAge, amount: hi }));
  const noneProj = run(base);
  const currentProj = rothConversionIsPlanned(pi) ? run(pi) : null;

  const opts = { legacyAge: pi.legacyAge || 95, retirementAge: pi.myRetirementAge,
                 heirTaxRate: pi.heirTaxRate ?? 0.25 };
  const retired = (proj) => proj.filter(r => r.myAge >= (pi.myRetirementAge || 0));

  // Cheap ordinary-income capacity left on the table: the deduction plus the 10%
  // and 12% bands, minus whatever ordinary income the year actually produced.
  // Real money — every unfilled dollar is one that could have left the pre-tax
  // account at 12% or less and never did.
  const unusedLowBrackets = (proj) => retired(proj).reduce((sum, r) => {
    const fs = r.filingStatus || pi.filingStatus || 'married_joint';
    const idx = r.year - BASE_TAX_YEAR;
    const brackets = bracketsFor(fs, idx, pi.inflationRate ?? 0.03);
    const twelve = brackets.find(b => b.rate === 0.12);
    if (!twelve || !Number.isFinite(twelve.max)) return sum;
    const ceiling = twelve.max + (r.federalDeduction || 0);
    const ordinary = Math.max(0, (r.taxableIncome || 0) - (r.realizedCapitalGains || 0)
                                 - (r.brokerageDividends || 0));
    return sum + Math.max(0, ceiling - ordinary);
  }, 0);

  const qcdTotal = (proj) => retired(proj).reduce((s, r) => s + (r.qcd || 0), 0);
  const rmdTotal = (proj) => retired(proj).reduce((s, r) => s + (r.rmd || 0), 0);
  const irmaaTotal = (proj) => retired(proj).reduce((s, r) => s + (r.irmaaSurcharge || 0), 0);
  // What share of benefits received actually got taxed, across the whole plan.
  const ssTaxedShare = (proj) => {
    const ss = retired(proj).reduce((s, r) => s + (r.socialSecurity || 0), 0);
    const taxed = retired(proj).reduce((s, r) => s + (r.taxableSS || 0), 0);
    return ss > 0 ? taxed / ss : null;
  };
  // The widow's-year exposure this plan still carries: the worst single year's
  // filing-status penalty, in today's dollars so plans are comparable.
  //
  // Measured only AFTER the conversion window closes. Inside it the household is
  // deliberately manufacturing income, so a death in those years shows a huge
  // filing-status penalty — which made converting look like it INCREASED widow
  // risk when it does the opposite. The exposure that matters is the steady
  // state the survivor actually lives in, which is the post-window one.
  const widowExposure = (proj) => {
    const infl = pi.inflationRate ?? 0.03;
    const y0 = proj[0] ? proj[0].year : BASE_TAX_YEAR;
    return retired(proj).filter(r => r.myAge > endAge).reduce((worst, r) => {
      const c = survivorTaxComparison({ row: r, pi, streams: ctx.streams });
      if (!c) return worst;
      const real = c.filingPenalty / Math.pow(1 + infl, Math.max(0, r.year - y0));
      return real > worst ? real : worst;
    }, 0);
  };

  const profile = (proj, label) => {
    if (!proj) return null;
    const s = scoreRothStrategy(proj, opts);
    const pv = presentValueOfTaxes(proj, { discountRate: pi.inflationRate ?? 0.03,
                                           baseYear: proj[0] && proj[0].year });
    return {
      label, ...s,
      pvTax: pv ? pv.present : null,
      unusedLowBrackets: Math.round(unusedLowBrackets(proj)),
      qcd: Math.round(qcdTotal(proj)),
      rmd: Math.round(rmdTotal(proj)),
      irmaa: Math.round(irmaaTotal(proj)),
      ssTaxedShare: ssTaxedShare(proj),
      widowExposure: Math.round(widowExposure(proj)),
      endPreTax: Math.round(s.endPreTax),
    };
  };

  const none = profile(noneProj, 'Convert nothing');
  const all = profile(allProj, 'Convert everything');
  const current = profile(currentProj, 'Your plan');
  if (!none || !all) return null;

  return {
    none, all, current,
    annualConversion: Math.round(hi), startAge, endAge, years,
    // Each argument, priced on its own, all measured against converting nothing.
    against: {
      qcdLost: none.qcd - all.qcd,
      lowBracketsLeftUnused: all.unusedLowBrackets - none.unusedLowBrackets,
      taxPaidEarlier: all.pvTax !== null && none.pvTax !== null ? all.pvTax - none.pvTax : null,
    },
    forIt: {
      ssTorpedoRemoved: none.ssTaxedShare !== null && all.ssTaxedShare !== null
        ? none.ssTaxedShare - all.ssTaxedShare : null,
      widowPenaltyRemoved: none.widowExposure - all.widowExposure,
      rmdsRemoved: none.rmd - all.rmd,
      irmaaRemoved: none.irmaa - all.irmaa,
    },
    verdict: all.afterTaxLegacy - none.afterTaxLegacy,
  };
};

// Where should the conversion tax come from? BETR answers that with a formula
// resting on assumed growth, assumed drag and an assumed horizon. This answers
// it by running the plan — three times, changing only the funding source — and
// comparing what each leaves behind. No assumption is added that the plan does
// not already make, which is the whole point: the formula's inputs are guesses,
// the plan's inputs are the user's own.
//
// The reason the two can disagree sharply: paying from a taxable account is
// cheaper per converted dollar (no gross-up, since the withdrawal that funds
// the tax is not itself ordinary income), but it also spends down the very
// account that funds early retirement and that heirs receive with a stepped-up
// basis. A formula that stops at growth rates cannot see either effect. This
// does, because the engine models both.
const conversionFundingComparison = (ctx, { heirTaxRate = 0.25 } = {}) => {
  if (!ctx || !ctx.pi || !rothConversionIsPlanned(ctx.pi)) return null;
  const run = (pi) => computeProjections(pi, ctx.accts, ctx.streams, ctx.assetList || [],
    ctx.events || [], ctx.recurring || [], ctx.currentYear);
  const opts = { legacyAge: ctx.pi.legacyAge || 95,
                 retirementAge: ctx.pi.myRetirementAge,
                 heirTaxRate: ctx.pi.heirTaxRate ?? heirTaxRate };

  const none = run({ ...withoutRothConversions(ctx.pi), rothConversionPreTaxFloor: 0 });
  const fromPortfolio = run({ ...ctx.pi, rothConversionTaxSource: 'withdrawal' });
  const fromTaxable = run({ ...ctx.pi, rothConversionTaxSource: 'brokerage' });

  const score = (proj) => {
    const s = scoreRothStrategy(proj, opts);
    if (!s) return null;
    const short = planShortfall(proj, { retirementAge: ctx.pi.myRetirementAge });
    return { ...s, fails: short ? short.fails : false,
             shortfall: short ? short.totalShortfall : 0 };
  };

  const a = score(none), b = score(fromPortfolio), c = score(fromTaxable);
  if (!a || !b || !c) return null;

  const best = [
    { key: 'none', label: 'No conversions', score: a },
    { key: 'withdrawal', label: 'Convert, tax from the portfolio', score: b },
    { key: 'brokerage', label: 'Convert, tax from taxable', score: c },
  ].reduce((x, y) => (y.score.afterTaxLegacy > x.score.afterTaxLegacy ? y : x));

  return {
    none: a, fromPortfolio: b, fromTaxable: c,
    current: ctx.pi.rothConversionTaxSource === 'brokerage' ? 'brokerage' : 'withdrawal',
    best: best.key, bestLabel: best.label,
    // What the funding choice alone is worth, holding the conversion schedule
    // fixed. This is the number BETR is really reaching for.
    fundingDelta: c.afterTaxLegacy - b.afterTaxLegacy,
    // And what converting at all is worth, measured from the BETTER of the two
    // funding routes. Deliberately allowed to go negative: on a plan with a
    // large taxable account and a modest heir rate, converting genuinely
    // destroys value, and a figure floored at zero would hide the one result
    // the user most needs to see.
    conversionDelta: Math.max(b.afterTaxLegacy, c.afterTaxLegacy) - a.afterTaxLegacy,
    conversionHelps: Math.max(b.afterTaxLegacy, c.afterTaxLegacy) > a.afterTaxLegacy,
  };
};

// ── WHAT THE TAXABLE ACCOUNT COSTS YOU TO SPEND ──────────────────────────────
// conversionFundingComparison answers which funding route ends up ahead.
// It does not answer the question people actually ask, which is *why* — and in
// particular what it costs to no longer own the brokerage dollars you handed to
// the IRS. That cost is real, it is large, and it is invisible in every
// break-even formula: the money is gone at the start of a thirty-year
// projection, so what you gave up is the balance plus everything it would have
// compounded into, minus the capital-gains tax you paid to liberate it.
//
// The decomposition below is exact rather than attributed. afterTaxLegacy is
// defined as roth + brokerage + preTax × (1 − heirRate), so differencing the
// two runs bucket by bucket reproduces the funding delta by construction —
// there is no residual to explain away, and `checks` proves it rather than
// asserting it.
const conversionFundingCost = (ctx, { heirTaxRate = 0.25 } = {}) => {
  if (!ctx || !ctx.pi || !rothConversionIsPlanned(ctx.pi)) return null;
  const pi = ctx.pi;
  const heirRate = pi.heirTaxRate ?? heirTaxRate;
  const legacyAge = pi.legacyAge || 95;
  const retirementAge = pi.myRetirementAge;
  const run = (over) => computeProjections({ ...pi, ...over }, ctx.accts, ctx.streams,
    ctx.assetList || [], ctx.events || [], ctx.recurring || [], ctx.currentYear);

  const fromTaxable = run({ rothConversionTaxSource: 'brokerage' });
  const fromPortfolio = run({ rothConversionTaxSource: 'withdrawal' });

  const endOf = (proj) => rowAtOrLast(proj, legacyAge) || {};
  const A = endOf(fromTaxable), B = endOf(fromPortfolio);
  const sum = (proj, field) => proj
    .filter(p => p.myAge >= (retirementAge ?? 0))
    .reduce((s, p) => s + (p[field] || 0), 0);

  const rothGain = (A.rothBalance || 0) - (B.rothBalance || 0);
  const taxableCost = (A.brokerageBalance || 0) - (B.brokerageBalance || 0);
  const preTaxGain = ((A.preTaxBalance || 0) - (B.preTaxBalance || 0)) * (1 - heirRate);
  const fundingDelta = rothGain + taxableCost + preTaxGain;

  // The principal actually handed over, and what it would have become.
  //
  // This is NOT the horizon bucket difference above, and the distinction is the
  // whole reason this function exists. On a plan that spends its taxable account
  // down to zero either way, the horizon difference in that bucket is exactly
  // zero — the cost was real but it surfaced somewhere else, as a bigger draw on
  // something else years earlier. Reporting zero there and calling it "what the
  // taxable account cost you" would be arithmetically true and completely
  // misleading.
  //
  // So the opportunity cost is computed as a counterfactual on the dollars
  // themselves: each year's tax payment compounded at the taxable account's own
  // growth rate to the end of the plan. It answers "what would those specific
  // dollars have become", which is the question, and it stands whether or not
  // the account survived to the horizon.
  const brokerageAccts = (ctx.accts || []).filter(a => a && isBrokerageAccount(a.type));
  const taxableCagr = brokerageAccts.length
    ? brokerageAccts.reduce((s2, a) => s2 + (a.cagr || 0) * (a.balance || 0), 0)
      / Math.max(1, brokerageAccts.reduce((s2, a) => s2 + (a.balance || 0), 0))
    : 0.05;
  const horizonAge = (rowAtOrLast(fromTaxable, legacyAge) || {}).myAge || legacyAge;
  let principal = 0;
  let compounded = 0;
  fromTaxable.forEach(row => {
    const paid = row.conversionTaxWithdrawal || 0;
    if (paid <= 0) return;
    principal += paid;
    compounded += paid * Math.pow(1 + taxableCagr, Math.max(0, horizonAge - row.myAge));
  });
  const forgoneGrowth = compounded - principal;

  // Selling appreciated shares to pay someone else's tax bill is itself a
  // taxable event. It is the most commonly forgotten line in this decision:
  // people compare "cash from the brokerage" against "withhold from the IRA"
  // as though the first were free to raise.
  const gainsTaxCost = sum(fromTaxable, 'capitalGainsTax') - sum(fromPortfolio, 'capitalGainsTax');

  // 'withdrawal' means "follow the plan's own withdrawal priority", so on a
  // plan that draws brokerage first the two routes are the SAME route and the
  // comparison is measuring a plan against itself. Silently returning ~0 would
  // read as "the choice doesn't matter here", which is the opposite of true.
  const priority = Array.isArray(pi.withdrawalPriority) ? pi.withdrawalPriority : ['pretax', 'brokerage', 'roth'];
  const degenerate = priority[0] === 'brokerage';

  return {
    heirRate,
    fromTaxable: { endRoth: A.rothBalance || 0, endBrokerage: A.brokerageBalance || 0, endPreTax: A.preTaxBalance || 0,
                   lifetimeConversions: Math.round(sum(fromTaxable, 'rothConversion')),
                   lifetimeTax: Math.round(sum(fromTaxable, 'totalTax')),
                   lifetimeIRMAA: Math.round(sum(fromTaxable, 'irmaaSurcharge')) },
    fromPortfolio: { endRoth: B.rothBalance || 0, endBrokerage: B.brokerageBalance || 0, endPreTax: B.preTaxBalance || 0,
                     lifetimeConversions: Math.round(sum(fromPortfolio, 'rothConversion')),
                     lifetimeTax: Math.round(sum(fromPortfolio, 'totalTax')),
                     lifetimeIRMAA: Math.round(sum(fromPortfolio, 'irmaaSurcharge')) },
    // The ledger, signed from the taxable-funded plan's point of view.
    ledger: [
      { key: 'roth', label: 'More of the conversion reached the Roth', amount: Math.round(rothGain) },
      { key: 'preTax', label: 'Pre-tax left to heirs, after their tax', amount: Math.round(preTaxGain) },
      { key: 'taxable', label: 'Taxable account you no longer own', amount: Math.round(taxableCost) },
    ],
    // The headline the break-even formulas skip: what the dollars you spent
    // would have been worth if you had simply kept them.
    taxableAccountCost: {
      principal: Math.round(principal),
      forgoneGrowth: Math.round(forgoneGrowth),
      wouldHaveBeenWorth: Math.round(compounded),
      gainsTaxToRaiseIt: Math.round(gainsTaxCost),
      cagr: taxableCagr,
      horizonAge,
      // Whether the horizon ledger can show this cost at all. When the taxable
      // account reaches zero under both routes, its line in the ledger is zero
      // and the cost has been absorbed by the rest of the plan — worth saying,
      // because a reader comparing the two figures will otherwise assume one of
      // them is wrong.
      absorbed: Math.abs(taxableCost) < 1 && (A.brokerageBalance || 0) < 1,
    },
    fundingDelta: Math.round(fundingDelta),
    better: fundingDelta > 0 ? 'brokerage' : 'withdrawal',
    degenerate,
    degenerateNote: degenerate
      ? "This plan withdraws from the brokerage account first, so 'pay from the portfolio' and 'pay from taxable' are close to the same instruction — the comparison below has little room to differ. Reorder withdrawal priority to make the choice mean something."
      : null,
    // The decomposition is exact by construction; this proves it instead of
    // claiming it, the same way conversionCostAudit does.
    checks: [{
      label: 'The three buckets reconcile to the funding difference',
      residual: Math.round(fundingDelta - (rothGain + taxableCost + preTaxGain)),
      ok: Math.abs(fundingDelta - (rothGain + taxableCost + preTaxGain)) < 1,
    }],
  };
};

// ── RETIRING THE 'both' CONTRIBUTOR ──────────────────────────────────────────
// A fixed-dollar account marked contributor:'both' lumps the employee deferral
// and the employer match into one number that nothing can take apart, and three
// places in this codebase each guessed differently:
//
//   the savings rate      counted it as NEITHER, so the money vanished from the
//                         numerator and from the employer tile — the card showed
//                         mine + employer ≠ total and nobody noticed
//   the tax engine        deducted NONE of it, because it could not tell how
//                         much had actually left a paycheck
//   checkContributionLimits  counted ALL of it as employee deferral
//
// The shipped default plan used 'both' on both 401(k)s, so a brand-new user's
// $28,000 of deferrals showed a 4.7% savings rate and drew no above-the-line
// deduction at all — roughly $6,200 of phantom federal tax in year one.
//
// The option is gone from the UI. This splits the legacy rows so the dollars
// survive and are finally attributed, at the same 8:3 the rest of the app
// already assumes (TYPICAL_DEFERRAL_RATE : TYPICAL_MATCH_RATE — Vanguard's
// participant deferral against the most common 50%-of-first-6% formula).
//
// The split is an assumption and cannot be anything else: the information was
// never captured. It is applied only to rows that carry no better answer —
// percent mode already holds the two rates separately and is simply relabelled.
const BOTH_SPLIT_EMPLOYEE_SHARE = TYPICAL_DEFERRAL_RATE / (TYPICAL_DEFERRAL_RATE + TYPICAL_MATCH_RATE);

const splitBothContributors = (accounts) => {
  if (!Array.isArray(accounts)) return { accounts: accounts || [], split: [] };
  const legacy = accounts.filter(a => a && a.contributor === 'both');
  if (legacy.length === 0) return { accounts, split: [] };

  let nextId = accounts.reduce((m, a) => Math.max(m, Number(a && a.id) || 0), 0);
  const out = [];
  const split = [];

  accounts.forEach(a => {
    if (!a || a.contributor !== 'both') { out.push(a); return; }
    // Percent mode never needed the flag: employeePercent and
    // employerMatchPercent already say who paid what. Relabel and move on —
    // splitting the row would double it.
    if (a.contributionMode === 'percent') { out.push({ ...a, contributor: 'me' }); return; }

    const total = a.contribution || 0;
    if (total <= 0) { out.push({ ...a, contributor: 'me' }); return; }

    const employee = Math.round(total * BOTH_SPLIT_EMPLOYEE_SHARE);
    const employer = total - employee;
    out.push({ ...a, contributor: 'me', contribution: employee });
    // The employer's share becomes its own row so the dollars are unchanged.
    // Balance 0 deliberately: the existing balance stays on the original row and
    // duplicating it here would invent money.
    out.push({ ...a, id: ++nextId, name: `${a.name || 'Account'} (employer)`,
               contributor: 'employer', contribution: employer, balance: 0 });
    split.push({ name: a.name, total, employee, employer });
  });

  return { accounts: out, split };
};

// ── SAVINGS-RATE WHAT-IF ─────────────────────────────────────────────────────
// "What if I saved five more points?" is the one question a working saver can
// actually act on this month, and the plan has never been able to answer it —
// the savings rate was a read-only statistic.
//
// Answering it means rebuilding the account list with larger contributions and
// re-running the projection, which is only honest if the rebuild moves exactly
// the money the savings rate counts. These two helpers mirror the UI's
// myContribShare rule EXACTLY: the employee's own deferral on every account in
// the household, since the rate's denominator is household earned income.
// Employer money is never touched — a match is the employer's contribution and
// scaling it would inflate the answer with dollars the saver did not commit.
//
// (Not modeled: a match that rises with the deferral it matches. Most plans do
// match up to a cap, so holding the match fixed makes the projection the
// conservative one rather than the flattering one.)
const scaleOwnContributions = (accts, factor) => (accts || []).map(a => {
  if (!a) return a;
  if (a.contributionMode === 'percent') {
    return { ...a, employeePercent: (a.employeePercent || 0) * factor };
  }
  if ((a.contributor || 'me') === 'employer') return a;
  return { ...a, contribution: (a.contribution || 0) * factor };
});

// Where new savings go when there is nothing to scale — a saver contributing $0
// today has no mix to preserve, and factor arithmetic has nothing to multiply.
// Preference order is pre-tax (the dollar that also cuts this year's tax bill),
// then any account the saver owns, then whatever exists. Returns the list
// unchanged when there is no account at all to receive it.
const addOwnContribution = (accts, dollars) => {
  if (!Array.isArray(accts) || accts.length === 0 || !(dollars > 0)) return accts || [];
  const mine = accts.filter(a => a && (a.owner === 'me' || a.owner === 'joint'));
  const pool = mine.length ? mine : accts;
  const preTax = pool.filter(a => isPreTaxAccount(a.type));
  const candidates = preTax.length ? preTax : pool;
  const dest = candidates.reduce((best, a) =>
    (a.balance || 0) > (best.balance || 0) ? a : best, candidates[0]);
  return accts.map(a => a === dest
    // Forced to fixed-dollar mode: a percent-mode row would need a salary to
    // convert against, and the caller already knows the dollars.
    ? { ...a, contributionMode: 'amount', contributor: 'me',
        contribution: (a.contribution || 0) + dollars }
    : a);
};

// ── WHERE THE NEXT SAVED DOLLAR SHOULD GO ────────────────────────────────────
// Scaling every account by one factor preserves the saver's MIX, which sounds
// respectful and gives bad advice the moment a limit binds. On the app's own
// default plan — two 401(k)s and a Roth IRA — raising the savings rate by half
// pushed the IRA to $9,000 against a $7,500 cap and reported a breach, while
// $34,600 of untouched 401(k) room sat next to it. The tool then suggested a
// taxable brokerage. Nobody would choose that; the arithmetic chose it.
//
// So the extra money is placed the way a person would place it: fill the
// tax-advantaged buckets in a priority order, each only up to what the IRS
// allows, and let a taxable account catch whatever is left over. The order is a
// PARAMETER rather than a constant, because reasonable people disagree about it
// (HSA-first versus IRA-first is a genuine argument, not an error) and because a
// plan with an employer match on only one spouse's plan has its own answer.
//
// Limits are per PERSON — two spouses each get their own 402(g) and IRA cap — so
// headroom is computed per owner, not per household.
//
// What this deliberately does NOT model: filling to the employer match first,
// the usual first step in any priority list. This engine stores a match as an
// unconditional percent of salary, independent of what the employee defers, so
// there is no match to "capture" by contributing more. Encoding a match-capture
// step here would be modelling a formula the projection does not run.
const SAVINGS_FILL_ORDER = ['hsa', 'ira', 'workplace', 'taxable'];

const savingsBucketOf = (a) => {
  if (!a) return null;
  if (a.type === 'hsa') return 'hsa';
  if (IRA_TYPES.has(a.type)) return 'ira';
  if (DEFERRAL_TYPES.has(a.type)) return 'workplace';
  if (isBrokerageAccount(a.type)) return 'taxable';
  return null;   // non-liquid or unknown: never a destination
};

// This year's employee dollars for a row, in whichever mode it is stored.
const employeeDollarsOf = (a, salaries = {}) => {
  if (!a) return 0;
  if ((a.contributor || 'me') === 'employer') return 0;
  if (a.contributionMode === 'percent') {
    const sal = (a.owner === 'spouse' ? salaries.spouse : salaries.me) || 0;
    return sal * (a.employeePercent || 0);
  }
  return a.contribution || 0;
};

// Room left in each capped bucket, given what the accounts already do.
//
// Most limits are per PERSON — two spouses each get their own 402(g) and their
// own IRA cap. The HSA is the exception. Under §223(b)(5) spouses covered by a
// family HDHP share ONE family limit: it is a household pool, not a cap each.
// Only the age-55 catch-up is individual, and it has to sit in that person's
// own HSA. So `shared` carries the household pool and `room[owner]` the
// individual ceiling; a fill has to respect both, and for the HSA the binding
// one is usually `shared`.
const savingsHeadroom = (accts, pi = {}, salaries = {}, year = new Date().getFullYear()) => {
  const L = contributionLimitsFor(year);
  const married = pi.filingStatus === 'married_joint';
  const hsaBase = married ? L.hsaFamily : L.hsaSelf;
  const room = { shared: {} };
  let hsaHousehold = 0;
  ['me', 'spouse'].forEach(owner => {
    const age = owner === 'spouse' ? (pi.spouseAge || 0) : (pi.myAge || 0);
    const mine = (accts || []).filter(a => a && (a.owner === 'spouse' ? 'spouse' : 'me') === owner);
    let deferral = 0, ira = 0, hsa = 0;
    mine.forEach(a => {
      const d = employeeDollarsOf(a, salaries);
      const b = savingsBucketOf(a);
      if (b === 'workplace') deferral += d;
      else if (b === 'ira') ira += d;
      else if (b === 'hsa') hsa += d;
    });
    hsaHousehold += hsa;
    const cu = workplaceCatchUp(age, L);
    room[owner] = {
      workplace: Math.max(0, (L.deferral + cu) - deferral),
      ira: Math.max(0, (L.ira + (age >= 50 ? L.iraCatchUp : 0)) - ira),
      hsa: Math.max(0, hsaBase + (age >= 55 ? L.hsaCatchUp55 : 0) - hsa),
      taxable: Infinity,
    };
  });
  // Unmarried filers have no household pool to share — the individual ceiling
  // above is the whole story, so the shared pool must not bind.
  room.shared.hsa = married
    ? Math.max(0, hsaBase
        + ((pi.myAge || 0) >= 55 ? L.hsaCatchUp55 : 0)
        + ((pi.spouseAge || 0) >= 55 ? L.hsaCatchUp55 : 0)
        - hsaHousehold)
    : Infinity;
  return room;
};

// Add `dollars` to the plan, filling buckets in `order` and never past a limit.
// Returns the new account list plus a ledger, because a number that moved with
// no account named beside it is exactly what made the old warning useless.
const fillSavingsToTarget = (accts, { dollars = 0, pi = {}, salaries = {},
                                      order = SAVINGS_FILL_ORDER } = {}) => {
  const placements = [];
  if (!Array.isArray(accts) || !(dollars > 0)) {
    return { accounts: accts || [], placements, overflow: 0, unplaced: Math.max(0, dollars) };
  }
  const room = savingsHeadroom(accts, pi, salaries);
  const added = new Map();          // account id -> dollars added
  let left = dollars;

  order.forEach(bucket => {
    if (left <= 0.5) return;
    // Within a bucket, the accounts with room, largest room first — it keeps the
    // number of touched accounts down, which reads better in the ledger.
    //
    // Room is read LIVE inside the loop, never captured up front. Two accounts
    // in the same bucket for the same person share one cap — a traditional and
    // a Roth IRA, or a 401(k) and a 403(b) — so a snapshot taken before the
    // loop hands the second account room the first one already spent. That is
    // precisely the breach this whole function exists to prevent.
    const effective = (owner) => {
      const own = (room[owner] || {})[bucket];
      const shared = room.shared[bucket];
      return Math.min(own === undefined ? Infinity : own,
                      shared === undefined ? Infinity : shared);
    };
    const rows = accts
      .map(a => ({ a, owner: a && a.owner === 'spouse' ? 'spouse' : 'me' }))
      .filter(({ a }) => savingsBucketOf(a) === bucket && (a.contributor || 'me') !== 'employer')
      .map(x => ({ ...x, snapRoom: effective(x.owner) }))
      .filter(x => x.snapRoom > 0.5)
      .sort((x, y) => (y.snapRoom === Infinity ? 1 : y.snapRoom)
                    - (x.snapRoom === Infinity ? 1 : x.snapRoom));

    rows.forEach(({ a, owner }) => {
      if (left <= 0.5) return;
      const r = effective(owner);
      if (!(r > 0.5)) return;
      const take = Math.min(left, r === Infinity ? left : r);
      if (!(take > 0.5)) return;
      added.set(a.id, (added.get(a.id) || 0) + take);
      placements.push({ id: a.id, name: a.name, bucket, owner, added: take,
                        capped: r !== Infinity && take >= r - 0.5 });
      const own = (room[owner] || {})[bucket];
      if (own !== undefined && own !== Infinity) room[owner][bucket] = own - take;
      const shared = room.shared[bucket];
      if (shared !== undefined && shared !== Infinity) room.shared[bucket] = shared - take;
      left -= take;
    });
  });

  const accounts = accts.map(a => {
    const extra = added.get(a && a.id);
    if (!(extra > 0)) return a;
    // Fixed-dollar from here on: a percent row would need the salary re-divided
    // out, and the caller is working in dollars.
    return { ...a, contributionMode: 'amount', contributor: 'me',
             contribution: employeeDollarsOf(a, salaries) + extra };
  });
  // `unplaced` is money the plan has nowhere to put — every bucket in the order
  // is capped or absent. Saying so is the useful part: it means "open an
  // account", not "you cannot save this much".
  return { accounts, placements, overflow: 0, unplaced: Math.max(0, left) };
};

// Take `dollars` back OUT, draining the order in reverse — the last dollar in is
// the first dollar out, so cutting back sheds taxable saving before it touches
// anything sheltered. Symmetric with the fill, and the advice a person would
// give.
const drainSavingsToTarget = (accts, { dollars = 0, salaries = {},
                                       order = SAVINGS_FILL_ORDER } = {}) => {
  const placements = [];
  if (!Array.isArray(accts) || !(dollars > 0)) {
    return { accounts: accts || [], placements, overflow: 0, unplaced: 0 };
  }
  const removed = new Map();
  let left = dollars;
  [...order].reverse().forEach(bucket => {
    if (left <= 0.5) return;
    const rows = accts
      .filter(a => savingsBucketOf(a) === bucket && (a.contributor || 'me') !== 'employer')
      .map(a => ({ a, have: employeeDollarsOf(a, salaries) - (removed.get(a.id) || 0) }))
      .filter(x => x.have > 0.5)
      .sort((x, y) => y.have - x.have);
    rows.forEach(({ a, have }) => {
      if (left <= 0.5) return;
      const take = Math.min(left, have);
      if (!(take > 0.5)) return;
      removed.set(a.id, (removed.get(a.id) || 0) + take);
      placements.push({ id: a.id, name: a.name, bucket,
                        owner: a.owner === 'spouse' ? 'spouse' : 'me', added: -take, capped: false });
      left -= take;
    });
  });
  const accounts = accts.map(a => {
    const cut = removed.get(a && a.id);
    if (!(cut > 0)) return a;
    return { ...a, contributionMode: 'amount', contributor: 'me',
             contribution: Math.max(0, employeeDollarsOf(a, salaries) - cut) };
  });
  return { accounts, placements, overflow: 0, unplaced: Math.max(0, left) };
};

// The account list that makes the saver's own contributions equal targetDollars.
// currentPersonal is what they contribute today, measured the same way — the UI
// reads it off the projection's perAccountContributions so growth is included.
//
// With `pi`/`salaries` supplied this fills and drains by priority order and
// respects every limit; without them it falls back to the old proportional
// scale, which is still what an unknown-salary caller can honestly do.
const accountsAtSavingsTarget = (accts, { currentPersonal = 0, targetDollars = 0,
                                          pi = null, salaries = null,
                                          order = SAVINGS_FILL_ORDER } = {}) => {
  if (!Array.isArray(accts)) return [];
  const target = Math.max(0, targetDollars);
  if (pi && salaries) {
    const delta = target - currentPersonal;
    if (Math.abs(delta) <= 0.5) return accts;
    return (delta > 0
      ? fillSavingsToTarget(accts, { dollars: delta, pi, salaries, order })
      : drainSavingsToTarget(accts, { dollars: -delta, salaries, order })).accounts;
  }
  if (currentPersonal > 0) return scaleOwnContributions(accts, target / currentPersonal);
  return addOwnContribution(accts, target);
};

// Same as above, but returns the ledger alongside the accounts so the UI can say
// which account each dollar went into and which cap stopped it.
const savingsTargetPlan = (accts, { currentPersonal = 0, targetDollars = 0,
                                    pi = {}, salaries = {},
                                    order = SAVINGS_FILL_ORDER } = {}) => {
  const target = Math.max(0, targetDollars);
  const delta = target - currentPersonal;
  if (!Array.isArray(accts) || Math.abs(delta) <= 0.5) {
    return { accounts: accts || [], placements: [], unplaced: 0, delta: 0,
             headroom: savingsHeadroom(accts || [], pi, salaries) };
  }
  const res = delta > 0
    ? fillSavingsToTarget(accts, { dollars: delta, pi, salaries, order })
    : drainSavingsToTarget(accts, { dollars: -delta, salaries, order });
  return { ...res, delta, headroom: savingsHeadroom(res.accounts, pi, salaries) };
};

// ── TRADITIONAL OR ROTH, WHILE YOU ARE STILL WORKING ─────────────────────────
// Every conversion tool in this app answers a question that only opens at
// retirement. The bigger decision, for anyone still earning, is which bucket
// this year's savings go into — and it gets made silently, by whatever the
// payroll form was set to years ago, every payday for the rest of a career.
//
// The rule is one line: defer when the rate you avoid now is higher than the
// rate you will pay later. What makes it hard is that both halves are moving.
// The rate now walks up as pay rises, and the rate later depends on a plan that
// has not happened yet. So this reports the comparison YEAR BY YEAR rather than
// as a single verdict, and then checks the verdict by running the whole plan
// both ways — because a per-year rate comparison ignores everything that is not
// a rate, and some of what it ignores is large.

// Which Roth type a pre-tax account's contributions would go to instead.
// Employer plans keep their plan type; an IRA stays an IRA.
const ROTH_COUNTERPART = {
  '401k': 'roth_401k', '403b': 'roth_403b', '457b': 'roth_457b', 'traditional_ira': 'roth_ira',
};
const TRADITIONAL_COUNTERPART = Object.fromEntries(
  Object.entries(ROTH_COUNTERPART).map(([k, v]) => [v, k]));

// Move FUTURE employee contributions to the other bucket, leaving balances
// where they are. Switching an account's type outright would convert the whole
// existing balance for free, which is not the decision being modelled — the
// question is where the NEXT dollar goes.
//
// THE COMPARISON HAS TO BE CASH-NEUTRAL, and getting this wrong is the classic
// error in this analysis. $28,000 into a traditional 401(k) and $28,000 into a
// Roth 401(k) are not the same decision: the Roth version costs more take-home
// pay, because the deduction is gone. A model that moves the contribution
// across unchanged pays that extra tax out of nowhere — the portfolio arrives
// at retirement identical in size but entirely tax-free, and Roth "wins" by a
// margin that is pure accounting error. (Measured on a real plan before this
// was fixed: $74,866 of extra working-year tax, and a retirement portfolio
// identical to the dollar.)
//
// Two framings are defensible, and which one is right depends on whether the
// deferral limit binds:
//
//   equalTakeHome     The textbook comparison. The Roth contribution is scaled
//                     to what the same paycheck buys — $28,000 traditional at a
//                     26.7% rate is $20,524 of Roth. Correct when you choose
//                     how much to save.
//
//   equalContribution Contribute the same number either way and fund the extra
//                     tax by saving less in the taxable account. Correct when
//                     you are already at the 402(g) limit, where a Roth dollar
//                     genuinely buys more sheltered space than a traditional
//                     one and that is a real Roth advantage.
//
// The employer match never moves. A match is pre-tax by default, and while
// SECURE 2.0 §604 permits a Roth match it is elective, immediately taxable, and
// not something to assume on a user's behalf. In percent mode the two rates are
// already stored separately, so only employeePercent travels.
const switchDeferrals = (accounts, { to = 'roth', taxRate = 0, mode = 'equalTakeHome',
                                     deferralDollars = null } = {}) => {
  if (!Array.isArray(accounts)) return accounts || [];
  const map = to === 'roth' ? ROTH_COUNTERPART : TRADITIONAL_COUNTERPART;
  const rate = Math.min(0.9, Math.max(0, taxRate || 0));
  // Moving TO Roth costs tax, so the same paycheck buys less; moving to
  // traditional refunds it, so the same paycheck buys more.
  const scale = mode === 'equalTakeHome'
    ? (to === 'roth' ? (1 - rate) : 1 / Math.max(0.1, 1 - rate))
    : 1;
  const out = [];
  let nextId = accounts.reduce((m, a) => Math.max(m, Number(a && a.id) || 0), 0);
  let taxableAdjustment = 0;   // equalContribution: what the taxable account funds

  accounts.forEach(a => {
    const target = a && map[a.type];
    const isPercent = a && a.contributionMode === 'percent';
    const employee = isPercent ? (a.employeePercent || 0) : (a.contribution || 0);
    if (!target || employee <= 0) { out.push(a); return; }

    const moved = employee * scale;
    if (mode === 'equalContribution' && !isPercent && deferralDollars === null) {
      // The tax the switch costs (or refunds), paid from taxable savings.
      taxableAdjustment += (to === 'roth' ? -1 : 1) * employee * rate;
    }

    // The source keeps its balance, its growth, and its employer match.
    out.push(isPercent ? { ...a, employeePercent: 0 } : { ...a, contribution: 0 });

    // A sibling account of the other type receives the employee contribution.
    // Merged into an existing account of that type when the user already has
    // one, so the projection doesn't sprout a duplicate row every time this
    // runs — and so the destination's own growth rate is respected.
    const existing = out.find(x => x && x.type === target && x.owner === a.owner);
    if (existing) {
      if (isPercent && existing.contributionMode === 'percent') {
        existing.employeePercent = (existing.employeePercent || 0) + moved;
        return;
      }
      if (!isPercent && existing.contributionMode !== 'percent') {
        existing.contribution = (existing.contribution || 0) + moved;
        return;
      }
    }
    nextId += 1;
    out.push({
      id: nextId,
      name: `${a.name} (${to === 'roth' ? 'Roth' : 'pre-tax'} deferrals)`,
      type: target,
      balance: 0,
      cagr: a.cagr,
      startAge: a.startAge,
      stopAge: a.stopAge,
      owner: a.owner,
      contributor: a.contributor,
      ...(isPercent
        ? { contributionMode: 'percent', employeePercent: moved, employerMatchPercent: 0 }
        : { contribution: moved, contributionGrowth: a.contributionGrowth || 0 }),
    });
  });

  // Percent-of-salary accounts carry a rate, not a dollar figure, so the caller
  // supplies the dollar deferral it measured from the projection. Held flat
  // rather than grown with salary — an approximation, and a stated one: it
  // understates the funding in later years, which is the conservative direction
  // for the mode that already flatters Roth.
  if (mode === 'equalContribution' && deferralDollars !== null) {
    taxableAdjustment = (to === 'roth' ? -1 : 1) * deferralDollars * rate;
  }
  if (taxableAdjustment !== 0) {
    let brokerage = out.find(x => x && isBrokerageAccount(x.type) && (x.contribution || 0) > 0)
      || out.find(x => x && isBrokerageAccount(x.type));
    // A plan with no taxable account used to drop the adjustment on the floor.
    // In the traditional direction that is the whole comparison: the deduction
    // was credited and the saving it produced was never asked to go anywhere,
    // which flatters traditional by exactly the amount this mode exists to make
    // it account for. The saving has to land somewhere, and a brokerage is
    // where it lands — so if the plan has none, open one.
    if (!brokerage && taxableAdjustment > 0) {
      const donor = out.find(x => x && (x.cagr || 0) > 0) || {};
      nextId += 1;
      brokerage = {
        id: nextId,
        name: 'Taxable savings (tax saved by deferring)',
        type: 'brokerage',
        balance: 0,
        contribution: 0,
        contributionGrowth: 0,
        // A touch below the deferral accounts: this money is taxed as it grows,
        // and pretending otherwise is the error being corrected here.
        cagr: Math.max(0, (donor.cagr || 0.07) - 0.01),
        startAge: donor.startAge,
        stopAge: donor.stopAge,
        owner: donor.owner || 'joint',
        contributor: 'me',
        costBasisPercent: 1,
      };
      out.push(brokerage);
    }
    if (brokerage) {
      const before = brokerage.contribution || 0;
      brokerage.contribution = Math.max(0, before + taxableAdjustment);
      // A reduction larger than the taxable saving that exists cannot come out
      // of a taxable account that isn't there. Recorded rather than absorbed:
      // silently clamping would flatter the OTHER side by the remainder.
      const applied = brokerage.contribution - before;
      if (Math.abs(applied - taxableAdjustment) > 0.5) {
        out._unfundedTaxableAdjustment = taxableAdjustment - applied;
      }
    } else {
      out._unfundedTaxableAdjustment = taxableAdjustment;
    }
  }
  return out;
};

// How much employee deferral is going in each year, and where. The table needs
// this to say what the decision is actually worth in dollars rather than only
// in percentage points.
const deferralsInYear = (row, accts) => {
  const per = row.perAccountContributions || {};
  let traditional = 0, roth = 0;
  (accts || []).forEach(a => {
    const amt = per[a.id] || 0;
    if (amt <= 0) return;
    if (isRothAccount(a.type)) roth += amt;
    else if (isPreTaxAccount(a.type)) traditional += amt;
  });
  return { traditional: Math.round(traditional), roth: Math.round(roth) };
};

const deferralDecision = (ctx, opts2 = {}) => {
  const probe = opts2.probe || 1000;
  if (!ctx || !ctx.pi) return null;
  const pi = ctx.pi;
  const run = (over = {}, accts = ctx.accts) => computeProjections({ ...pi, ...over }, accts,
    ctx.streams, ctx.assetList || [], ctx.events || [], ctx.recurring || [], ctx.currentYear);

  const current = run();
  if (!current.length) return null;

  const retireAge = pi.myRetirementAge || 65;
  // The rate later has to be read from a plan with NO conversions, and this is
  // the same trap the break-even work hit. On a plan converting aggressively,
  // the pre-tax account is empty by the mid-60s, so the marginal rate across
  // the retirement years collapses to 10% — not because those dollars were
  // cheap, but because they were already taxed at 39% on the way out. Reading
  // that 10% back as "what a deferral will cost you later" makes traditional
  // look enormously better than it is, on the strength of a tax bill the
  // conversion programme already paid.
  //
  // So the comparison is against the rate the pre-tax balance would face if
  // left alone. That is the alternative a deferral decision is actually made
  // against.
  const converting = rothConversionIsPlanned(pi);
  const baseline = converting
    ? run(withoutRothConversions(pi))
    : current;
  // Measured with the SAME instrument as the near side. rateNow is an all-in
  // marginal cost — federal, state, the Social Security torpedo, IRMAA — so the
  // later side has to be too. It used to be projectedWithdrawalRate, which is
  // the federal ordinary bracket and nothing else, and the comparison silently
  // dropped every non-federal cost from one side of it. On a plan in Alabama
  // that put an all-in 25.9% today against a bracket-only 22.0% later and
  // reported the 3.9-point difference as a reason to defer — when the entire
  // gap was the state tax the later figure had thrown away.
  const laterCost = projectedWithdrawalCost(baseline, pi, { retirementAge: retireAge });
  const later = laterCost
    ? { rate: laterCost.rate, low: laterCost.low, high: laterCost.high, sample: laterCost.sample }
    : projectedWithdrawalRate(baseline, pi);

  // ── The year-by-year comparison ────────────────────────────────────────
  // rateNow uses a NEGATIVE probe: the question is what removing a dollar of
  // income saves, not what adding one costs. At a bracket edge those differ,
  // and a deferral decision is only ever interesting at a bracket edge.
  const years = current
    .filter(r => r.myAge < retireAge)
    .map(r => {
      const m = marginalCostOfNextDollar({ row: r, pi, probe: -Math.abs(probe) });
      const rateNow = m ? m.rate : 0;
      const gap = rateNow - later.rate;
      return {
        age: r.myAge,
        year: r.year,
        rateNow,
        federalNow: m ? m.federalRate : 0,
        stateNow: m ? m.stateRate : 0,
        rateLater: later.rate,
        gap,
        // A gap under a point is noise given everything the projection does not
        // know. Saying "traditional, by 0.4 points" would be false precision.
        favors: Math.abs(gap) < 0.01 ? 'close' : (gap > 0 ? 'traditional' : 'roth'),
        deferrals: deferralsInYear(r, ctx.accts),
        ssTorpedo: m ? m.components.ssTorpedo : 0,
        irmaa: m ? m.components.irmaa : 0,
      };
    });

  // ── The whole-plan check ───────────────────────────────────────────────
  // A per-year rate comparison ignores everything that is not a rate: that
  // Roth balances carry no RMD, that a smaller pre-tax balance means a smaller
  // widow's-year problem and a smaller heir tax bill, that a traditional
  // deferral frees cash today which then compounds in a taxable account. Some
  // of that is worth more than the rate gap. So run it both ways.
  const opts = { legacyAge: pi.legacyAge || 95, retirementAge: retireAge,
                 heirTaxRate: pi.heirTaxRate ?? 0.25 };
  const score = (proj) => {
    const s = scoreRothStrategy(proj, opts);
    if (!s) return null;
    const short = planShortfall(proj, { retirementAge: retireAge });
    return { ...s, fails: short ? short.fails : false, shortfall: short ? short.totalShortfall : 0 };
  };

  // The rate used to make the switch cash-neutral is the one measured on the
  // first working year — the rate the decision is actually made at.
  const switchRate = years.length ? years[0].rateNow : 0;
  const mode = opts2.mode === 'equalContribution' ? 'equalContribution' : 'equalTakeHome';
  const firstYearDeferral = years.length ? years[0].deferrals : { traditional: 0, roth: 0 };
  const sw = (to) => switchDeferrals(ctx.accts, { to, taxRate: switchRate, mode,
    deferralDollars: mode === 'equalContribution'
      ? (to === 'roth' ? firstYearDeferral.traditional : firstYearDeferral.roth)
      : null });
  const variants = {
    current: score(current),
    allRoth: score(run({}, sw('roth'))),
    allTraditional: score(run({}, sw('traditional'))),
  };
  // Ranking cannot be legacy alone. On a plan that runs out of money every way
  // you cut it, all three variants end at zero and the "winner" is whichever
  // happened to sort first — a coin toss presented as advice. Solvency first,
  // then how badly it misses, then legacy.
  const ranked = Object.entries(variants)
    .filter(([, v]) => v)
    .sort((a, b) => {
      if (a[1].fails !== b[1].fails) return a[1].fails ? 1 : -1;
      if (a[1].fails && b[1].fails) return a[1].shortfall - b[1].shortfall;
      return b[1].afterTaxLegacy - a[1].afterTaxLegacy;
    });
  const best = ranked.length ? ranked[0][0] : 'current';
  const anyFails = Object.values(variants).some(v => v && v.fails);

  return {
    retireAge,
    workingYears: years.length,
    rateLater: later,
    // The decomposition of the later rate, so a reader who expected the bracket
    // number can see the difference rather than concluding one of the two
    // screens is broken.
    rateLaterDetail: laterCost,
    // Whether the "later" rate came from a no-conversion baseline rather than
    // from the plan as configured. Shown, because a reader comparing this
    // figure against the conversion tables will otherwise think one is wrong.
    rateLaterFromBaseline: converting,
    years,
    variants,
    best,
    // How the switch was made cash-neutral, so the reader can see the
    // comparison is like-for-like rather than having to trust that it is.
    neutrality: {
      mode,
      taxRate: switchRate,
      note: mode === 'equalTakeHome'
        ? `Roth contributions are scaled to what the same take-home pay buys at your ${Math.round(switchRate * 1000) / 10}% marginal rate. Contributing the same NUMBER to a Roth would cost more paycheck, and comparing those two would flatter Roth by exactly the tax nobody paid.`
        : `Contributions are held equal and the difference in tax runs through the taxable account — deferring puts the tax it saves INTO that account, and choosing Roth instead pays the tax by putting less in. Either way the paycheck is the same, and the saving compounds where it actually would: somewhere its dividends are taxed every year and its gains are taxed at sale. This is the right framing when you are already at the deferral limit, where a Roth dollar shelters more than a traditional one and that is a genuine advantage.`,
      // The out-of-pocket figures the equal-contribution framing turns on: a
      // Roth dollar costs a whole dollar of spendable pay, a deferred dollar
      // costs less, and the gap is what has to be invested for the two to be
      // the same decision. Stated in dollars because that is the form the
      // choice actually takes on a payroll form.
      annualDeferral: Math.round(firstYearDeferral.traditional + firstYearDeferral.roth),
      outOfPocketRoth: Math.round(firstYearDeferral.traditional + firstYearDeferral.roth),
      outOfPocketTraditional: Math.round((firstYearDeferral.traditional + firstYearDeferral.roth) * (1 - switchRate)),
      sideAccountAnnual: Math.round((firstYearDeferral.traditional + firstYearDeferral.roth) * switchRate),
    },
    // When every variant runs out of money, the legacy figures are all zero and
    // the comparison is between shortfalls, not between outcomes. Say so — a
    // reader shown "all-Roth wins" on three zeros would take it as a real result.
    anyFails,
    // What switching every future employee deferral is worth, against the mix
    // in place today. Signed, and allowed to be negative — "your current split
    // already beats both extremes" is a real and useful answer.
    rothDelta: variants.allRoth && variants.current
      ? variants.allRoth.afterTaxLegacy - variants.current.afterTaxLegacy : 0,
    traditionalDelta: variants.allTraditional && variants.current
      ? variants.allTraditional.afterTaxLegacy - variants.current.afterTaxLegacy : 0,
  };
};

// ── SHOULD I CONVERT BEFORE I STOP WORKING? ──────────────────────────────────
// The default conversion window opens at retirement for a good reason: a
// conversion stacks on top of salary, so while you are working it is taxed at
// the top of your working rate rather than in the empty bracket space a
// retirement year offers. That is the usual answer, and it is usually right.
//
// It is not always right. A large pre-tax balance can be too big to drain in
// the bridge years alone, and a year with a bonus-free salary, a sabbatical, or
// a spouse who has already stopped can be cheaper than it looks. Rather than
// asserting either way, this converts while working and reports what happened.
const convertWhileWorking = (ctx, { startAge = null } = {}) => {
  if (!ctx || !ctx.pi || !rothConversionIsPlanned(ctx.pi)) return null;
  const pi = ctx.pi;
  const retireAge = pi.myRetirementAge || 65;
  const from = startAge ?? pi.myAge;
  if (from >= retireAge) return null;   // nothing to bring forward

  const run = (over) => computeProjections({ ...pi, ...over }, ctx.accts, ctx.streams,
    ctx.assetList || [], ctx.events || [], ctx.recurring || [], ctx.currentYear);
  const opts = { legacyAge: pi.legacyAge || 95, retirementAge: retireAge,
                 heirTaxRate: pi.heirTaxRate ?? 0.25 };
  const score = (proj) => {
    const s = scoreRothStrategy(proj, opts);
    if (!s) return null;
    const short = planShortfall(proj, { retirementAge: retireAge });
    return { ...s, fails: short ? short.fails : false };
  };

  const stages = conversionStagesOf(pi);
  const currentStart = stages.length ? Math.min(...stages.map(s => s.startAge)) : retireAge;

  // Extend the schedule backwards rather than replacing it, so the comparison
  // isolates the START AGE and changes nothing else about the strategy.
  const earlier = stages.length
    ? stages.map((s, i) => i === 0 ? { ...s, startAge: from } : s)
    : null;

  const asIs = score(run({}));
  const earlyProj = earlier ? run({ rothConversionStages: earlier }) : null;
  const early = earlyProj ? score(earlyProj) : null;
  if (!asIs || !early) return null;

  const convertedWhileWorking = earlyProj
    .filter(r => r.myAge < retireAge)
    .reduce((s, r) => s + (r.rothConversion || 0), 0);

  return {
    startAge: from,
    currentStartAge: currentStart,
    retireAge,
    asIs, early,
    convertedWhileWorking: Math.round(convertedWhileWorking),
    delta: early.afterTaxLegacy - asIs.afterTaxLegacy,
    helps: early.afterTaxLegacy > asIs.afterTaxLegacy,
    // The reason it usually does not: a conversion stacks on salary.
    extraTax: early.lifetimeTax - asIs.lifetimeTax,
  };
};

// ── WHAT BREAKS FIRST ────────────────────────────────────────────────────────
// The projection has always computed unfundedShortfall — spending dollars the
// portfolio could not supply — and shown it in one badge on one table. A plan
// can be short for six years in its sixties, recover when Social Security
// starts, and still print a healthy legacy figure on the dashboard. Nothing
// aggregated it, so nothing said so.
//
// planShortfall reduces a projection to its failure record.
const planShortfall = (proj, { retirementAge = 0 } = {}) => {
  if (!proj || proj.length === 0) return null;
  const short = proj.filter(p => (p.unfundedShortfall || 0) > 0);
  // Depletion is measured from retirement on. A pre-retirement zero is a plan
  // that has not started saving yet, not a plan that has run out.
  const depleted = proj.find(p => p.myAge >= retirementAge && (p.totalPortfolio || 0) <= 0);
  const worst = short.reduce((a, b) => (!a || b.unfundedShortfall > a.unfundedShortfall ? b : a), null);
  return {
    fails: short.length > 0,
    firstShortYear: short.length ? short[0] : null,
    lastShortYear: short.length ? short[short.length - 1] : null,
    shortYearCount: short.length,
    totalShortfall: short.reduce((s, p) => s + (p.unfundedShortfall || 0), 0),
    worstYear: worst,
    // A plan can be short in some years and fully funded again later — the case
    // a legacy figure hides completely. Measured on FUNDING, not on the
    // portfolio: income arriving late (a pension, Social Security) can cover
    // spending from then on even though the portfolio never comes back.
    recovers: short.length > 0 && short[short.length - 1] !== proj[proj.length - 1],
    depletedYear: depleted || null,
    // How thin it ever gets: the smallest ratio of end-of-year portfolio to that
    // year's spending target, from retirement on. Under 1 means the plan enters
    // a year with less than a year of spending behind it.
    thinnestYear: proj
      .filter(p => p.myAge >= retirementAge && (p.desiredIncome || 0) > 0)
      .reduce((a, b) => {
        const r = (b.totalPortfolio || 0) / b.desiredIncome;
        return (!a || r < a.ratio) ? { row: b, ratio: r } : a;
      }, null),
  };
};

// Bisect one assumption until the plan just fails. Every dimension here is
// monotone — more spending, more inflation and lower returns can only hurt — so
// a bisection is exact rather than a search that might miss a pocket.
//
// Reported as the value itself, not as a percentage of the assumption: "the plan
// breaks if spending reaches $X" is actionable in a way that "breaks at +14%" is
// not. Returns null when the plan fails already, or survives the whole range —
// both of which are answers the caller must state rather than paper over.
const STRESS_DIMENSIONS = {
  // Percentage points shaved off EVERY account's growth rate.
  returnDrop: {
    lo: 0, hi: 0.10,
    worseIsHigher: true,
    apply: (v, ctx) => ({ ...ctx, accts: ctx.accts.map(a => ({ ...a, cagr: Math.max(0, (a.cagr || 0) - v) })) }),
  },
  // An absolute inflation rate, replacing the plan's own.
  inflation: {
    lo: 0, hi: 0.15,
    worseIsHigher: true,
    apply: (v, ctx) => ({ ...ctx, pi: { ...ctx.pi, inflationRate: v } }),
  },
  // An absolute annual spending target in today's dollars.
  spending: {
    lo: 0, hi: null, // hi derived from the plan's own spending
    worseIsHigher: true,
    apply: (v, ctx) => ({ ...ctx, pi: { ...ctx.pi, desiredRetirementIncome: v } }),
  },
};

// The survivable edge of one assumption: the worst value the plan still funds
// every year of. It is the same bisection breakingPoint reports, without
// breakingPoint's first question (does the plan as configured survive?) — so it
// also answers for a plan that is already short, which is exactly the plan
// that most needs to hear "spending $X less would close it". The Dashboard's
// verdict asks it that; the What Breaks First report asks breakingPoint.
// ctx.opts is handed to the projection, so a what-if's projection options
// (guardrails, the QCD switch, this year's actual return) are respected.
const survivableEdge = (ctx, dimension, { steps = 16 } = {}) => {
  const dim = STRESS_DIMENSIONS[dimension];
  if (!dim || !ctx || !ctx.pi) return null;
  const run = (v) => {
    const c = dim.apply(v, ctx);
    const proj = computeProjections(c.pi, c.accts, c.streams, c.assetList || [],
      c.events || [], c.recurring || [], c.currentYear, c.opts);
    return planShortfall(proj, { retirementAge: c.pi.myRetirementAge });
  };
  const lo = dim.lo;
  const hi = dim.hi !== null ? dim.hi
    : Math.max(1, (ctx.pi.desiredRetirementIncome || 0) * 5);
  const atLo = run(lo);
  if (!atLo || atLo.fails) return { dimension, failsAtBest: true, value: null, lo, hi };
  const atHi = run(hi);
  if (atHi && !atHi.fails) return { dimension, survivesRange: true, value: null, lo, hi };
  // Invariant: run(a) survives, run(b) fails. Halve until they meet.
  let a = lo, b = hi;
  for (let i = 0; i < steps; i++) {
    const mid = (a + b) / 2;
    if (run(mid).fails) b = mid; else a = mid;
  }
  // `a` is the last value that survives — the edge, stated conservatively.
  return { dimension, value: a, breaksAt: b, lo, hi };
};

const breakingPoint = (ctx, dimension, { steps = 16 } = {}) => {
  const dim = STRESS_DIMENSIONS[dimension];
  if (!dim || !ctx || !ctx.pi) return null;
  // The plan AS CONFIGURED, not the low end of the sweep. For the spending
  // dimension the low end is $0/yr, which no plan fails — so testing the range
  // rather than the plan reported a comfortable cushion for a plan that is
  // already short today.
  const base = computeProjections(ctx.pi, ctx.accts, ctx.streams, ctx.assetList || [],
    ctx.events || [], ctx.recurring || [], ctx.currentYear, ctx.opts);
  const atBase = planShortfall(base, { retirementAge: ctx.pi.myRetirementAge });
  if (!atBase || atBase.fails) return { dimension, alreadyFails: true, value: null, base: null };
  const edge = survivableEdge(ctx, dimension, { steps });
  if (edge.failsAtBest) return { dimension, alreadyFails: true, value: null, base: edge.lo };
  if (edge.survivesRange) return { dimension, survivesRange: true, value: null, base: edge.hi };
  return { dimension, value: edge.value, breaksAt: edge.breaksAt, alreadyFails: false, survivesRange: false };
};

// The earliest retirement age (for the plan's first person) at or after the
// planned one that funds every year. Moved through planAtRetirementAge — the
// same function the Dashboard's retirement-age lever uses — so salary ends and
// contributions stop with it, rather than only relabelling the year. Tried one
// year at a time rather than bisected: the answer is an integer, a later
// retirement is not strictly monotone when it moves income across a tax
// cliff, and the first age that works is the one worth reporting.
// Returns { age } or { age: null } when nothing up to maxAge works.
const earliestSurvivingRetirementAge = (ctx, { maxAge = 75 } = {}) => {
  if (!ctx || !ctx.pi) return null;
  const from = ctx.pi.myRetirementAge || 65;
  for (let age = from; age <= Math.max(from, maxAge); age++) {
    const moved = age === from ? { pi: ctx.pi, accts: ctx.accts, streams: ctx.streams }
      : planAtRetirementAge(ctx.pi, ctx.accts, ctx.streams, { myRetirementAge: age });
    const proj = computeProjections(moved.pi, moved.accts, moved.streams, ctx.assetList || [],
      ctx.events || [], ctx.recurring || [], ctx.currentYear, ctx.opts);
    const s = planShortfall(proj, { retirementAge: age });
    if (s && !s.fails) return { age, delay: age - from };
  }
  return { age: null, delay: null };
};

// A contribution window with no bounds funds NOTHING. The projection gates
// contributions on `ownerAge >= account.startAge && ownerAge < account.stopAge`,
// and both comparisons against `undefined` are false — so an account that never
// had the two fields set contributes $0 for the life of the plan, silently,
// with the contribution amount sitting right there in the row.
//
// The manual account form has always defaulted both from the plan, so a
// hand-entered account is never in this state. The AI patch layer does not
// require them, which meant a model asked to "add a 401(k) I put $20,000 a year
// into" produced a validated, approved account that stayed at zero forever and
// never appeared in a single total.
//
// Missing bounds now mean "the whole working life": start now, stop at the
// owner's retirement age. An account genuinely meant never to receive money
// says so the explicit way — startAge === stopAge, the idiom the test fixtures
// already use — and that is left exactly as it is.
// The last age the plan is asked about. legacyAge is what the UI calls it; the
// life expectancies are the fallback, and 95 is the last resort so an open-ended
// window is never accidentally empty.
const planHorizonAge = (pi = {}) => {
  const candidates = [pi.legacyAge, pi.myLifeExpectancy, pi.spouseLifeExpectancy]
    .filter(Number.isFinite);
  return candidates.length ? Math.max(...candidates) : 95;
};

// ── INPUT COERCION AT THE BOUNDARY ───────────────────────────────────────────
// The engine assumes its numeric fields are numbers. The UI guarantees that;
// an imported file does not — handleImport checks that lists are lists and
// stops there. One income stream saved with a blank amount put NaN into 609
// fields of the projection; a missing desiredRetirementIncome put NaN in every
// row. Neither threw, so the tables just filled with $NaN.
//
// Money and rate fields are coerced here, once, before anything reads them.
// Ages are deliberately left alone: an undefined spouseAge MEANS something
// (there is no spouse) and the engine already handles that. Objects are only
// copied when a field actually had to change, so valid input keeps its identity
// and its numbers to the bit.
const numOr = (v, d) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : d;
  if (v === '' || v === null || v === undefined) return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const coerceFields = (obj, spec, required = []) => {
  if (!obj || typeof obj !== 'object') return obj;
  let out = obj;
  for (const [k, d] of Object.entries(spec)) {
    // Present-and-wrong is coerced. Absent is left alone unless the engine is
    // known to produce NaN without it: an absent optional key already reads as
    // zero through `|| 0` downstream, and filling it would copy every object
    // that simply omitted it — which is most of them.
    if (!(k in obj) && !required.includes(k)) continue;
    const v = numOr(obj[k], d);
    if (v !== obj[k]) {            // NaN !== NaN, so a NaN is replaced too
      if (out === obj) out = { ...obj };
      out[k] = v;
    }
  }
  return out;
};
const sanitizePlanInputs = (pi, accts, streams) => {
  // desiredRetirementIncome is multiplied without a guard, so absent → NaN in
  // every row; it is the one personal-info field that must be filled.
  const p = coerceFields(pi, {
    desiredRetirementIncome: 0, inflationRate: 0.03, heirTaxRate: 0.25,
    charitableGivingPercent: 0, survivorSpendingFactor: 0.75,
  }, ['desiredRetirementIncome']);
  const a = Array.isArray(accts) ? accts.map(x => {
    const y = coerceFields(x, {
      balance: 0, contribution: 0, cagr: 0, contributionGrowth: 0,
      employeePercent: 0, employerMatchPercent: 0,
    }, ['balance']);
    // A cost basis is a share of the balance. Above 1 is a typo; the engine
    // would otherwise book a negative gain and a negative tax on the sale.
    if (typeof y.costBasisPercent === 'number' && (y.costBasisPercent > 1 || y.costBasisPercent < 0)) {
      return { ...y, costBasisPercent: Math.min(1, Math.max(0, y.costBasisPercent)) };
    }
    return y;
  }) : [];
  const st = Array.isArray(streams)
    // A stream with no amount at all put NaN into 609 fields; it is filled.
    ? streams.map(x => coerceFields(x, { amount: 0, cola: 0, growthRate: 0 }, ['amount']))
    : [];
  return { pi: p, accts: a, streams: st };
};

const normalizeContributionWindow = (accts, pi = {}) => {
  if (!Array.isArray(accts)) return [];
  return accts.map(a => {
    if (!a) return a;
    const hasStart = Number.isFinite(a.startAge);
    const hasStop = Number.isFinite(a.stopAge);
    if (hasStart && hasStop) return a;
    // 'joint' follows the primary, which is what the account form does.
    const spouse = a.owner === 'spouse';
    const age = spouse ? pi.spouseAge : pi.myAge;
    const ret = spouse ? pi.spouseRetirementAge : pi.myRetirementAge;
    return {
      ...a,
      startAge: hasStart ? a.startAge : (Number.isFinite(age) ? age : 0),
      stopAge: hasStop ? a.stopAge : (Number.isFinite(ret) ? ret : Infinity),
    };
  });
};

// ── THE PLAN A NEW USER STARTS FROM ─────────────────────────────────────────
// Lives here rather than in the app because it is plan DATA, not presentation,
// and because two surfaces read it: the desktop builds a new plan from it, and
// both it and the phone merge a SAVED plan over it so a file missing a field
// projects identically on either. A second copy of this object is how the two
// would quietly diverge — a plan with no ltcModel, say, would bill care on one
// and not the other.
// One read of the clock for every derived default below, so ages and birth years
// cannot disagree with each other.
const DEFAULT_TODAY_YEAR = new Date().getFullYear();

const DEFAULT_PLAN_INFO = {
  myAge: 35,
  spouseAge: 33,
  myRetirementAge: 65,
  spouseRetirementAge: 65,
  // Derived, never hardcoded. These were literal 1991/1993, which agreed with
  // myAge/spouseAge only during the year they were written — every year after,
  // the starter plan claimed to be 35 while the RMD and FRA math ran off a
  // birth year that made them older.
  myBirthYear: DEFAULT_TODAY_YEAR - 35,
  spouseBirthYear: DEFAULT_TODAY_YEAR - 33,
  filingStatus: 'married_joint',
  state: 'Alabama',
  // 61% of the $180,000 household gross below. The familiar "70-80% of
  // pre-retirement income" rule is quoted on GROSS pay, which for this couple
  // still contains 7.65% FICA and an 11%-of-pay savings rate — both of which
  // stop at retirement. Netting those out, 61% of gross is roughly 75% of what
  // they actually live on today, which is the middle of the conventional range.
  // It is also what this savings rate genuinely supports over a 33-year
  // retirement: the plan clears it with ~16% of spending headroom, where 70% of
  // gross would leave under 2%. A starter scenario should be comfortable, not
  // balanced on a knife edge — but it must not be a fantasy either.
  desiredRetirementIncome: 110000,
  inflationRate: 0.03,
  withdrawalPriority: ['pretax', 'brokerage', 'roth'], // Order: first to last
  // Bracket-fill withdrawal order: '' (off) or a bracket label such as '12%'.
  // When set, retirement spending comes from pre-tax first up to the top of
  // that bracket, then follows the priority order with pre-tax held back.
  withdrawalBracketFill: '',
  charitableGivingPercent: 0, // Percentage of retirement spending donated to charity (enables QCD strategy)
  // Planned Roth conversions: move this much per year from largest pre-tax account to largest Roth account.
  // Conversions are treated as ordinary income in the projection engine (affects taxes and SS taxation).
  rothConversionAmount: 0,       // Annual conversion amount (0 = disabled)
  rothConversionInflationAdjust: true, // true: amount is today's $, indexed each year; false: same nominal amount every year
  rothConversionStartAge: 0,     // Age to begin converting (0 = use smart default: myRetirementAge)
  rothConversionEndAge: 0,       // Age to stop converting (0 = use smart default: rmdStartAge - 1)
  rothConversionBracket: '',     // If set ('22%','24%','32%'), fill to this bracket instead of fixed amount
  rothConversionIrmaaTier: null, // If an integer, fill to that IRMAA tier's MAGI edge instead. Mutually
                                 // exclusive with the two above; null means "not this mode". Listed here
                                 // so the third mode is discoverable next to the other two rather than
                                 // existing only where it happens to be read.
  rothConversionTaxSource: 'withdrawal', // 'withdrawal' = tax paid via normal withdrawal priority, 'brokerage' = tax paid from brokerage account
  rothConversionPreTaxFloor: 0,  // Preserve this much pre-tax balance (today's $); stop converting once pre-tax hits it (0 = no floor)
  // Conversion guardrail: pause or throttle conversions while the portfolio is
  // materially below where it stood when the programme began, measured in
  // today's dollars. A conversion is a discretionary, irreversible tax payment
  // funded by selling assets — making it in a down market sells shares cheap and
  // removes the ones that would have carried the recovery. Off by default: it
  // changes an existing plan's behaviour, so it is opt-in.
  rothConversionGuardrailEnabled: false,
  rothConversionGuardrailReturnFloor: 0, // pause when LAST year's portfolio return was below this
  rothConversionGuardrailFloor: 0,    // fraction of the normal conversion still done (0 = pause fully)
  // §72(t) SEPP: substantially equal periodic payments let you tap a pre-tax
  // account before 59½ without the 10% penalty, in exchange for locking the
  // payment schedule until 59½ or 5 years, whichever is longer. Off by default —
  // it's a deliberate strategy, not something to assume on a user's behalf.
  // (The 457(b) exemption and the rule of 55 are applied automatically from
  // account type and retirement age; they need no toggle.)
  sepp72tEnabled: false,
  heirTaxRate: 0.25,             // Heirs' assumed ordinary rate on inherited PRE-TAX dollars (SECURE Act 10-year drain) — used by the Roth optimizer's after-tax legacy score
  displayBasis: 'nominal',       // 'nominal' = future dollars as the engine computes them; 'real' = the same plan restated in today's purchasing power
  legacyAge: 95,                 // Planning horizon / legacy target age
  // Spending phases (go-go / slow-go / no-go): staged multipliers on base
  // retirement spending. Disabled by default — flat spending is the classic
  // (conservative) assumption; enabling this models the "retirement smile."
  // Guyton-Klinger spending guardrails as a PLAN setting (see GUARDRAILS below
  // computeProjections' helpers). Off by default: it changes what a plan spends,
  // so it is opted into, never assumed.
  spendingGuardrailsEnabled: false,
  guardrailBandPct: 0.20,        // rate this far above/below target trips a guardrail
  guardrailAdjustPct: 0.10,      // each trip moves the portfolio withdrawal this much
  guardrailSunsetYears: 15,      // no capital-preservation cuts in the plan's last N years
  guardrailInflationRule: true,  // skip the inflation raise after a losing year while over target
  guardrailInflationCapPct: 0.06,// largest inflation raise in one year (0 = no cap)
  guardrailFloorPct: 0,          // never spend below this share of the plan (0 = no floor)
  guardrailTarget: 'schedule',   // 'schedule' = follow the plan's own path; 'classic' = first-year rate
  // How retirement spending is decided (see WITHDRAWAL STRATEGIES). '' = derived
  // from the older switch: 'guardrails' when spendingGuardrailsEnabled, else
  // 'target' — so a plan saved before this field existed keeps its behaviour.
  withdrawalStrategy: '',
  strategyRatePct: 0.04,         // constant-dollar, fixed-% and Vanguard: the withdrawal rate
  vanguardCeilingPct: 0.05,      // Vanguard dynamic spending: largest real rise in a year
  vanguardFloorPct: 0.025,       // … and largest real fall
  vpwRealReturn: null,           // VPW: expected real return; null = the plan's own
  spendingPhasesEnabled: false,
  goGoEndAge: 75,                // Last age of the go-go phase (inclusive)
  slowGoEndAge: 85,              // Last age of the slow-go phase (inclusive); no-go after
  goGoMultiplier: 1.0,           // Spending multiplier during go-go years
  slowGoMultiplier: 0.85,        // Spending multiplier during slow-go years
  noGoMultiplier: 0.75,          // Spending multiplier during no-go years
  // Survivor modeling: when enabled, models the financial impact of a spouse dying
  // before the planning horizon ends. Changes filing status, stops income streams,
  // and applies SS survivor benefit rules.
  // On by default. A married plan that ignores the first death is not a neutral
  // simplification — it keeps two Social Security cheques and the joint brackets
  // running for years after one of them has stopped, which is the single largest
  // structural error a couple's plan can carry. It is a switch rather than a
  // constant because it genuinely moves the horizon (see migration 6), and
  // because a user who wants the simpler view should be able to have it.
  survivorModelEnabled: true,
  survivorSpendingFactor: 0.75,  // Surviving spouse spends this fraction of the couple's target income
  myLifeExpectancy: 85,          // Expected age at death (primary)
  spouseLifeExpectancy: 87,      // Expected age at death (spouse)
  // Healthcare expense modeling
  healthcareModel: 'none',       // 'none','basic','moderate','comprehensive','custom' — default OFF: the engine's modeled costs overestimate for most people, so users should bake healthcare into their desired spending. Opt in on the Personal tab.
  pre65HealthcareAnnual: 12000,  // Annual healthcare cost per person before Medicare (ACA/employer)
  // Pre-65 coverage model: 'flat' = fixed annual cost above; 'aca' = retired
  // under-65 members buy marketplace coverage where the premium is MAGI-driven
  // (benchmark − premium tax credit, 2026 post-ARPA rules with the 400% FPL cliff).
  pre65Coverage: 'flat',
  acaBenchmarkPremium: 14000,    // Unsubsidized silver benchmark (SLCSP) per person/yr — replace with your healthcare.gov quote
  post65OOPAnnual: 2000,         // Annual out-of-pocket after Medicare (copays, dental, vision)
  includeMedigap: true,          // Include supplemental/Medigap insurance
  ltcModel: 'none',              // 'none','default','custom' — LTC off by default so the starter scenario doesn't show two large spike clusters at ages 82–84 (my LTC window) and 86–88 (spouse's). Real risk, but a probabilistic/insurance concern that confuses first-time users looking at point-estimate cash flow. Enable on the Personal tab when ready.
  ltcMonthlyAmount: 5900,        // Custom LTC monthly cost
  ltcDurationMonths: 28,         // How many months of LTC to plan for before death
  medicalInflation: 0.05         // Healthcare-specific inflation rate
};

// ── SETTINGS THAT ARE ON BUT OUT OF SIGHT ────────────────────────────────────
// Simple mode hides the controls for these, and a hidden setting keeps moving
// the projection — that is the point of "hides screens, never settings". But a
// reader who cannot see a conversion strategy or a survivor assumption cannot
// explain their own numbers, which is the "hidden from, not simplified for" case
// the mode was built to avoid. So each one that is actually ON is named, in the
// words the rest of the app uses for it (rothConversionModeLabel is the same
// describer the Scenarios report prints).
//
// Only settings that CHANGE the projection and whose control simple mode hides.
// Defaults are not listed: a plan that does nothing unusual shows no notice.
const DEFAULT_WITHDRAWAL_ORDER = ['pretax', 'brokerage', 'roth'];
const WITHDRAWAL_BUCKET_WORDS = { pretax: 'pre-tax', brokerage: 'brokerage', roth: 'Roth' };
const activeAdvancedSettings = (pi, fmt = (v) => '$' + Math.round(v).toLocaleString('en-US')) => {
  if (!pi) return [];
  const out = [];
  // Roth conversions were listed here until v2.48.0. Their controls moved to
  // the Taxes & Roth tab, which simple mode shows and cannot hide them on, so
  // naming them as "set in the full view" became untrue.
  const order = Array.isArray(pi.withdrawalPriority) ? pi.withdrawalPriority : DEFAULT_WITHDRAWAL_ORDER;
  if (order.join() !== DEFAULT_WITHDRAWAL_ORDER.join()) {
    out.push({ key: 'withdrawalPriority', label: 'Withdrawal order',
      detail: order.map(k => WITHDRAWAL_BUCKET_WORDS[k] || k).join(' → ') });
  }
  if (pi.withdrawalBracketFill) {
    out.push({ key: 'withdrawalPriority', label: 'Pre-tax spending',
      detail: `drawn first, up to the ${pi.withdrawalBracketFill} bracket each year` });
  }
  const strat = withdrawalStrategyOf(pi);
  if (strat === 'guardrails') {
    const r = guardrailRuleOfPlan(pi);
    out.push({ key: 'guardrails', label: 'Withdrawal strategy',
      detail: `Guyton-Klinger guardrails: the withdrawal moves ${Math.round(r.adjustPct * 100)}% when its rate strays ${Math.round(r.bandPct * 100)}% from ${r.target === 'classic' ? 'the first-year rate' : 'the plan\u2019s path'}` });
  } else if (strat !== 'target') {
    out.push({ key: 'guardrails', label: 'Withdrawal strategy', detail: withdrawalStrategySummary(pi) });
  }
  if (pi.spendingPhasesEnabled) {
    out.push({ key: 'spendingPhases', label: 'Spending phases',
      detail: 'spending steps down in later retirement' });
  }
  if (pi.filingStatus === 'married_joint' && pi.survivorModelEnabled) {
    const pct = Math.round((pi.survivorSpendingFactor ?? 0.75) * 100);
    out.push({ key: 'survivor', label: 'Survivor modelling',
      detail: `after the first death, spending drops to ${pct}% and the survivor files single` });
  }
  if ((pi.charitableGivingPercent || 0) > 0) {
    out.push({ key: 'charitable', label: 'Charitable giving',
      detail: `${pi.charitableGivingPercent}% of spending, given as QCDs once eligible` });
  }
  if (pi.useDetailedCurrentYear) {
    out.push({ key: 'currentYear', label: 'This year',
      detail: 'uses your detailed paystub and K-1 figures from the Current Year screen' });
  }
  return out;
};

// ── WHAT THE PLAN ASSUMES ────────────────────────────────────────────────────
// Every assumption the plan's numbers rest on, in plain words, with the value
// in use and where it comes from — one list for the Assumptions tab and the
// Plan Summary report, so what is printed and what is on screen cannot differ.
// activeAdvancedSettings above names only the unusual switches that are on;
// this names everything, defaults included, because a default is still an
// assumption someone may want to change.
// Each item: { group, label, value, note, source? }.
const HEALTHCARE_MODEL_WORDS = {
  none: ['not costed separately', null],
  in_spending: ['already in your spending', null],
  basic: ['Basic', 'Medicare premiums and modest out-of-pocket costs from 65; a flat cost before 65.'],
  moderate: ['Moderate', 'Medicare, a Medigap policy and out-of-pocket costs from 65; a flat cost before 65.'],
  comprehensive: ['Comprehensive', 'Medicare, a Medigap policy and out-of-pocket costs from 65; a flat cost before 65.'],
  custom: ['your own figures', 'The costs you entered for before and after 65.'],
};
const planAssumptions = (pi = {}, accts = []) => {
  const pct = (v) => `${(Math.round(v * 1000) / 10).toFixed(1)}%`;
  const money = (v) => '$' + Math.round(v || 0).toLocaleString('en-US');
  const married = pi.filingStatus === 'married_joint';
  const out = [];
  const add = (group, label, value, note, source) => out.push({ group, label, value, note: note || null, source: source || null });
  const medInfl = pi.medicalInflation || MEDICAL_INFLATION_RATE;

  // Money and markets.
  const infl = pi.inflationRate ?? 0.03;
  add('Money and markets', 'Inflation', `${pct(infl)} a year`,
    'Grows your spending and anything else stated in today’s dollars.');
  const invested = (accts || []).filter(a => (a.balance || 0) > 0 && Number.isFinite(a.cagr));
  const total = invested.reduce((sum, a) => sum + a.balance, 0);
  if (total > 0) {
    const w = invested.reduce((sum, a) => sum + a.balance * a.cagr, 0) / total;
    add('Money and markets', 'Investment growth', `${pct(w)} a year`,
      `The rates you gave your accounts, averaged by balance: about ${pct(w - infl)} more than inflation. The same every year here; Will it last? tests uneven markets.`);
  }
  add('Money and markets', 'Healthcare costs', `grow ${pct(medInfl)} a year`,
    'Faster than general inflation, as they have run historically. Applies to Medicare premiums and any care costs.');

  // How long.
  const legacy = pi.legacyAge || 95;
  if (Number.isFinite(pi.myAge)) {
    add('How long', 'Money has to last', `until ${married ? 'the younger of you is' : 'you are'} ${legacy}`,
      `Chance ${married ? 'at least one of you reaches' : 'you reach'} ${legacy}: ${Math.round(householdChanceAliveAt(pi, legacy) * 100)}%. Planning past the likely age is what keeps a long life from running the money out.`,
      'US life tables (CDC, 2022)');
  }
  if (married && pi.survivorModelEnabled) {
    const firstIsMe = survivorOf(pi) === 'spouse';
    const planned = plannedLifespans(pi);
    add('How long', 'First death', `${firstIsMe ? 'you' : 'your spouse'} at ${firstIsMe ? pi.myLifeExpectancy : pi.spouseLifeExpectancy}`,
      `Your life expectancies decide who goes first. The survivor is planned through ${firstIsMe ? planned.spouseLifeExpectancy : planned.myLifeExpectancy}, files single from the next year, and spends ${Math.round((pi.survivorSpendingFactor ?? 0.75) * 100)}% of the couple’s budget.`);
  } else if (married) {
    add('How long', 'Deaths', 'not modelled', 'You are both planned through the planning age. Turn on survivor planning to see a death’s effect on taxes and income.');
  }

  // Spending.
  const strat = withdrawalStrategyOf(pi);
  if (strat === 'target') {
    add('Spending', 'How much you spend', `${money(pi.desiredRetirementIncome)} a year after tax, in today’s dollars`,
      'Rises with inflation. The plan finds the withdrawals and taxes that pay for it.');
  } else {
    add('Spending', 'How much you spend', withdrawalStrategySummary(pi),
      'Your spending follows the withdrawal rule, so it moves with your portfolio.');
  }
  if (pi.spendingPhasesEnabled) add('Spending', 'Spending phases', 'on', 'Spending steps down in later retirement, as it does for most retirees.');
  const hc = HEALTHCARE_MODEL_WORDS[pi.healthcareModel || 'none'] || [String(pi.healthcareModel), null];
  const aca = pi.pre65Coverage === 'aca';
  add('Spending', 'Healthcare', hc[0], healthcareCostsModeled(pi)
    ? (aca ? hc[1].replace('a flat cost before 65', 'ACA premiums before 65, priced from your income') : hc[1])
    : 'Medicare Part B and D premiums are still added from 65. Anything else is assumed to be inside your spending.');
  const care = ltcPlanFor(pi);
  if (!care) {
    add('Spending', 'Long-term care', 'none planned', 'About 7 in 10 people who reach 65 need some care; Personal Info can plan for it.',
      'US Department of Health and Human Services');
  } else {
    const who = (p) => p && p.months > 0;
    const me = care.me, sp = care.spouse;
    const one = (p) => `${p.months} months at ${money(p.monthly)} a month`;
    const value = married && who(me) && who(sp) && me.months === sp.months && me.monthly === sp.monthly
      ? `${one(me)}, each of you`
      : [who(me) ? `${married ? 'you' : ''} ${one(me)}`.trim() : null, married && who(sp) ? `your spouse ${one(sp)}` : null].filter(Boolean).join('; ');
    add('Spending', 'Long-term care', value || 'none',
      'In today’s dollars, in the last months of each life, growing with healthcare costs.',
      'Genworth Cost of Care Survey, 2024 medians');
  }

  // Social Security.
  const cut = SS_SHORTFALL_PRESETS[pi.ssShortfall] || (pi.ssShortfall === 'custom'
    ? { year: pi.ssShortfallYear, payable: pi.ssShortfallPayable } : null);
  add('Social Security', 'Benefits', cut ? `cut to ${Math.round(cut.payable * 100)}% from ${cut.year}` : 'paid in full',
    cut ? 'The trust-fund shortfall, if Congress does nothing.'
      : 'As promised. The Trustees project an automatic cut to 78% in 2033 if Congress does nothing; Personal Info can plan for it.',
    '2026 Social Security Trustees Report');

  // Taxes.
  const years = Object.keys(PUBLISHED_FIGURES.brackets.years).map(Number).filter(y => y >= BASE_TAX_YEAR);
  const status = { married_joint: 'married filing jointly', married_separate: 'married filing separately',
    head_of_household: 'head of household', single: 'single' }[pi.filingStatus || 'single'] || pi.filingStatus;
  add('Taxes', 'Federal tax', `today’s law, ${status}`,
    `Official figures for ${years.join(' and ')}. After that each grows at the index the law uses: brackets and deductions by chained CPI, about a quarter point a year less than inflation.`,
    `IRS, SSA, CMS and HHS figures for ${years.join(' and ')}`);
  add('Taxes', 'Senior deduction', `$${SENIOR_DEDUCTION_AMOUNT.toLocaleString('en-US')} per person 65+, through ${SENIOR_DEDUCTION_LAST_YEAR}`,
    'Then it ends, as the 2025 tax law says. It shrinks above $75,000 of income ($150,000 joint).');
  if (pi.state) {
    const rate = STATE_TAX_RATES[pi.state] || 0;
    add('Taxes', 'State tax', pi.state, STATE_TAX_CONFIG[pi.state]
      ? 'Its own rates, deductions and rules for Social Security, pensions and retirement-account withdrawals.'
      : rate === 0 ? 'No state income tax.'
        : `A flat ${+(rate * 100).toFixed(2)}% on income above the federal standard deduction${STATES_EXEMPT_ALL_RETIREMENT_DISTRIBUTIONS.has(pi.state) ? '; retirement income is exempt' : ''}.`);
  }
  if (aca && healthcareCostsModeled(pi)) {
    add('Taxes', 'ACA credits before 65', 'today’s law',
      'The extra credits expired after 2025, so income above 400% of the poverty line gets no credit at all.');
  }
  return out;
};

// ── READING A SAVED PLAN ────────────────────────────────────────────────────
// The projection-relevant normalisation of a saved file, in one place, so the
// desktop and the phone project the same plan identically.
//
// The app's own loader also carries migrations for things the projection never
// sees (which panels are hidden, the current-year slice). Those stay there.
// What lives here is everything that CHANGES A NUMBER:
//   • a file from a newer build is refused rather than half-understood
//   • v3→v4 split contributor:'both' rows, which the tax engine could not deduct
//   • v5→v6 turned survivor modelling on for married plans, which moves spending,
//     filing status and Social Security
//   • a missing field takes the plan default, not undefined
// A test pins this against the app's loader so the two cannot drift.
const PLAN_SCHEMA_VERSION = 6;
const normalizeSavedPlan = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const version = typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 0;
  if (version > PLAN_SCHEMA_VERSION) return null;   // newer than this build understands
  let accts = Array.isArray(raw.accounts) ? raw.accounts : [];
  if (version < 4) accts = splitBothContributors(accts).accounts;
  // The app runs its migrations on the RAW file and merges defaults afterwards,
  // so a migration that asks "did the file say anything here?" must be decided
  // before the defaults answer for it. Getting that order wrong makes a single
  // filer's absent flag read as the default's true instead of the migration's
  // false — a different projection from the same file.
  let saved = raw.personalInfo || {};
  if (version < 6) {
    // Mirrors the app loader's v5→v6 migration exactly, including the part that
    // is easy to get wrong: a MARRIED plan is forced on even if it explicitly
    // saved false, because before v6 that flag was not a considered choice. A
    // single filer keeps whatever it saved (the flag is inert there anyway).
    const married = saved.filingStatus === 'married_joint';
    saved = { ...saved, survivorModelEnabled: married ? true : (saved.survivorModelEnabled ?? false) };
  }
  const pi = { ...DEFAULT_PLAN_INFO, ...saved };
  return {
    pi,
    accts,
    streams: Array.isArray(raw.incomeStreams) ? raw.incomeStreams : [],
    assets: Array.isArray(raw.assets) ? raw.assets : [],
    events: Array.isArray(raw.oneTimeEvents) ? raw.oneTimeEvents : [],
    recurring: Array.isArray(raw.recurringExpenses) ? raw.recurringExpenses : [],
    schemaVersion: version,
  };
};
// ── ONE SCENARIO FROM A PANEL OF CONTROLS ────────────────────────────────────
// The Sandbox hands a reader several levers at once and has to answer with ONE
// plan, which means the order the levers are applied in is part of the answer
// rather than an implementation detail:
//
//   Retirement ages go first. They move the last salary year, the contribution
//   stop ages and a conversion window that starts at retirement — so everything
//   after this measures against the working life the reader just chose, not the
//   one they started with.
//
//   Claim ages next, repriced from PIA. Independent of retirement on purpose:
//   retiring at 62 and claiming at 70 is one of the most consequential
//   combinations in retirement planning, and a tool that chained them together
//   could not express it.
//
//   The savings rate after both, because the salary years it fills against have
//   just moved. A target set while working to 65 means something different once
//   the plan works to 70, and using the pre-shift figure would quietly fill a
//   different number of years than the reader is looking at.
//
//   Spending and the strategy levers last: none depends on the others, and both
//   conversion levers have to come after the retirement shift — clearing a
//   conversion before the shift would carefully move a window that is about to
//   be deleted, and SETTING a bracket before it would size the default window
//   (retirement age to the year before RMDs) against the old retirement age
//   rather than the one the reader just chose.
//
// Every lever is optional. An absent one means "leave the plan alone", so a
// Sandbox with nothing touched returns the plan unchanged — asserted, not
// assumed, because a scenario engine that quietly perturbs an untouched plan
// makes every panel on the page a lie.
const sandboxScenario = (base = {}, controls = {}) => {
  let pi = { ...(base.pi || {}) };
  let accts = Array.isArray(base.accts) ? base.accts : [];
  let streams = Array.isArray(base.streams) ? base.streams : [];
  const moved = [];

  const target = {};
  if (Number.isFinite(controls.myRetirementAge)) target.myRetirementAge = controls.myRetirementAge;
  if (Number.isFinite(controls.spouseRetirementAge)) target.spouseRetirementAge = controls.spouseRetirementAge;
  if (Object.keys(target).length) {
    const r = planAtRetirementAge(pi, accts, streams, target);
    pi = r.pi; accts = r.accts; streams = r.streams;
    moved.push(...r.moved);
  }

  const claims = controls.claimAges || {};
  if (Number.isFinite(claims.me) || Number.isFinite(claims.spouse)) {
    const before = streams;
    streams = streamsAtClaimAges(streams, pi, claims);
    streams.forEach((st, i) => {
      const was = before[i];
      if (st !== was && was && st.startAge !== was.startAge) {
        moved.push({ kind: 'stream', id: st.id, name: st.name, field: 'startAge',
                     from: was.startAge, to: st.startAge });
      }
    });
  }

  // Individual income streams — business, rental, anything whose reliability
  // is not in the reader's control. Keyed by stream id; each entry may switch
  // the stream off, scale its amount, or end it earlier (or later).
  //
  // After retirement ages and claim ages on purpose: retiring moves salary end
  // ages and claiming reprices Social Security, and an adjustment the reader
  // made to a stream has to apply to the stream as those left it — a 50% cut to
  // a benefit claimed at 70 is half the age-70 benefit, not half the plan's.
  // Before savings, because the savings lever reads salaries off the streams.
  //
  // "Off" removes the stream rather than zeroing it: a zero-dollar stream still
  // counts as a stream to code that asks whether one exists (a survivor's
  // benefit choice, an annuity's purchase), and "without this income" means it
  // is not there at all. Ids no longer in the plan are ignored, so a stream
  // deleted after a scenario was set up cannot break it.
  const adj = controls.streamAdjustments;
  if (adj && typeof adj === 'object') {
    const money = (v) => '$' + Math.round(v).toLocaleString('en-US');
    const kept = [];
    streams.forEach(st => {
      const a = adj[st.id];
      if (!a || typeof a !== 'object') { kept.push(st); return; }
      if (a.off === true) {
        moved.push({ kind: 'stream', id: st.id, name: st.name, field: 'income', from: 'on', to: 'off' });
        return;
      }
      let next = st;
      if (Number.isFinite(a.scale) && a.scale >= 0 && Math.abs(a.scale - 1) > 1e-9) {
        next = { ...next, amount: (st.amount || 0) * a.scale };
        moved.push({ kind: 'stream', id: st.id, name: st.name, field: 'amount',
                     from: money(st.amount || 0), to: money(next.amount) });
      }
      if (Number.isFinite(a.endAge) && a.endAge !== st.endAge && st.type !== 'social_security') {
        next = { ...next, endAge: a.endAge };
        moved.push({ kind: 'stream', id: st.id, name: st.name, field: 'endAge',
                     from: st.endAge, to: a.endAge });
      }
      kept.push(next);
    });
    streams = kept;
  }

  const sav = controls.savings;
  if (sav && Number.isFinite(sav.targetDollars) && Number.isFinite(sav.currentPersonal)) {
    // Salaries come from the streams as they now stand, so a retirement age the
    // reader just moved is already reflected in what there is to save out of.
    const salaries = earnedIncomeByOwner(streams);
    const planned = savingsTargetPlan(accts, {
      currentPersonal: sav.currentPersonal, targetDollars: sav.targetDollars,
      pi, salaries, order: sav.order || SAVINGS_FILL_ORDER });
    accts = planned.accounts;
    (planned.placements || []).forEach(pl => {
      moved.push({ kind: 'account', id: pl.id, name: pl.name, field: 'contribution',
                   from: null, to: null, added: pl.added });
    });
    if (planned.unplaced > 0.5) {
      moved.push({ kind: 'note', name: 'Unplaced savings', field: 'unplaced',
                   from: null, to: Math.round(planned.unplaced) });
    }
  }

  // Individual accounts — what the saver puts into each one, and the age the
  // contributions stop. The question it answers is where the saving goes, not
  // how much: cut the 401(k), fund the brokerage, and see whether the plan can
  // bridge an early retirement without penalties. Keyed by account id; each
  // entry may set `employee` (the saver's own dollars this year) and `stopAge`.
  //
  // After the savings lever on purpose, so an explicit per-account figure wins
  // over the bulk fill for that account (the UI offers one or the other).
  //
  // The saver's dollars only. A percent-of-salary row keeps its employer match
  // and its link to salary: the new dollars are re-expressed as a percent of
  // the owner's salary, so they still grow with pay. A fixed-dollar row keeps
  // its contribution growth. Employer-only rows are not the saver's to move and
  // are left alone. An account whose contribution window has already closed
  // (a brokerage account that was never funded) is reopened from today to the
  // owner's retirement age when it is given dollars, unless a stop age is set.
  // Ids no longer in the plan are ignored.
  const acctAdj = controls.accountAdjustments;
  if (acctAdj && typeof acctAdj === 'object') {
    const money = (v) => '$' + Math.round(v).toLocaleString('en-US');
    const salaries = earnedIncomeByOwner(streams);
    accts = accts.map(a => {
      const x = a && acctAdj[a.id];
      if (!x || typeof x !== 'object') return a;
      if ((a.contributor || 'me') === 'employer') return a;
      const owner = a.owner === 'spouse' ? 'spouse' : a.owner === 'joint' ? 'joint' : 'me';
      const ownerAge = owner === 'spouse' ? (pi.spouseAge || 0)
        : owner === 'joint' ? Math.max(pi.myAge || 0, pi.spouseAge || 0) : (pi.myAge || 0);
      const ownerRetire = owner === 'spouse' ? (pi.spouseRetirementAge || pi.myRetirementAge || 65)
        : (pi.myRetirementAge || 65);
      let next = a;
      if (Number.isFinite(x.employee) && x.employee >= 0) {
        const was = employeeDollarsOf(a, salaries);
        if (Math.abs(was - x.employee) >= 0.5) {
          if (a.contributionMode === 'percent') {
            const sal = owner === 'spouse' ? salaries.spouse : owner === 'me' ? salaries.me : 0;
            if (sal > 0) next = { ...next, employeePercent: x.employee / sal };
          } else {
            next = { ...next, contribution: x.employee };
          }
          if (next !== a) {
            const closed = !(ownerAge >= (a.startAge ?? 0) && ownerAge < (a.stopAge ?? 0));
            if (x.employee > 0 && closed && !Number.isFinite(x.stopAge)) {
              next = { ...next, startAge: ownerAge, stopAge: Math.max(ownerAge + 1, ownerRetire) };
            }
            moved.push({ kind: 'account', id: a.id, name: a.name, field: 'contribution',
                         from: money(was), to: money(x.employee) });
          }
        }
      }
      if (Number.isFinite(x.stopAge) && x.stopAge !== next.stopAge) {
        moved.push({ kind: 'account', id: a.id, name: a.name, field: 'stopAge',
                     from: next.stopAge, to: x.stopAge });
        next = { ...next, stopAge: x.stopAge,
                 startAge: Math.min(next.startAge ?? ownerAge, x.stopAge) };
      }
      return next;
    });
  }

  if (Number.isFinite(controls.desiredRetirementIncome)) {
    pi = { ...pi, desiredRetirementIncome: Math.max(0, controls.desiredRetirementIncome) };
  }

  if (controls.rothConversions === false) pi = withoutRothConversions(pi);

  // The conversion TARGET, not just the switch. "Fill to the top of the 22%
  // bracket" is the decision people actually weigh, and it was only reachable
  // by editing the plan on Tax Planning — so the one lever most worth trying
  // three ways was the one the Sandbox could not touch.
  //
  // withRothConversionTarget clears the plan's other conversion modes (a fixed
  // amount, an IRMAA tier, a staged schedule) before applying the bracket,
  // because conversionStagesOf consults a schedule BEFORE any scalar mode: a
  // staged plan left intact would silently override every bracket the reader
  // picked and show them one projection wearing four different labels. It
  // leaves the window alone, so a plan with explicit start/end ages keeps them
  // and a plan without gets the default window measured from whatever
  // retirement age is now in force.
  // A bracket and an IRMAA tier are different targets measured on different
  // bases — a bracket top is TAXABLE income, an IRMAA edge is MAGI — so they
  // cannot both be in force. The UI offers them as one control for that reason;
  // if both arrive anyway the bracket wins, matching the engine's own rule
  // wherever the two meet.
  const wasConv = rothConversionIsPlanned(pi) ? rothConversionModeLabel(pi) : 'none';
  if (controls.rothConversionBracket) {
    pi = withRothConversionTarget(pi, { bracket: controls.rothConversionBracket });
    moved.push({ kind: 'note', name: 'Roth conversions', field: 'fill to',
                 from: wasConv, to: `the ${controls.rothConversionBracket} bracket` });
  } else if (controls.rothConversionStaged) {
    // The two-stage strategy the engine has always been able to run but no
    // control could ask for: fill a bracket while the income is invisible to
    // Medicare, then hold an IRMAA tier once it is not. The hinge age is
    // DERIVED from the Medicare age and the lookback, never typed, and the
    // schedule is built from the plan as it stands AFTER any retirement shift,
    // so the stages span the window the reader is actually looking at.
    // Built before withRothConversionTarget, which clears stages on its way in.
    const st = controls.rothConversionStaged;
    const stages = irmaaAwareConversionStages(pi, {
      freeBracket: st.freeBracket || '24%',
      chargedTier: Number.isInteger(st.chargedTier) ? st.chargedTier : 1,
    });
    pi = withRothConversionTarget(pi, { stages });
    moved.push({ kind: 'note', name: 'Roth conversions', field: 'staged',
                 from: wasConv, to: rothConversionModeLabel(pi) });
  } else if (Number.isInteger(controls.rothConversionIrmaaTier)) {
    pi = withRothConversionTarget(pi, { irmaaTier: controls.rothConversionIrmaaTier });
    moved.push({ kind: 'note', name: 'Roth conversions', field: 'hold under',
                 from: wasConv, to: rothConversionModeLabel(pi) });
  }

  // The withdrawal-side levers. Both are plan facts (they change what the plan
  // says to do), so they belong on pi rather than in opts.
  //   withdrawalBracketFill — spend pre-tax up to the top of a bracket before
  //     touching anything else. '' switches it off, which is a real answer and
  //     therefore distinguished from "leave the plan alone" (undefined).
  //   withdrawalPriority — the order the categories are drawn in.
  if (typeof controls.withdrawalBracketFill === 'string'
      && controls.withdrawalBracketFill !== (pi.withdrawalBracketFill || '')) {
    moved.push({ kind: 'note', name: 'Spend pre-tax up to', field: 'bracket',
                 from: pi.withdrawalBracketFill || 'off', to: controls.withdrawalBracketFill || 'off' });
    pi = { ...pi, withdrawalBracketFill: controls.withdrawalBracketFill };
  }
  if (Array.isArray(controls.withdrawalPriority) && controls.withdrawalPriority.length) {
    const words = { pretax: 'pre-tax', brokerage: 'brokerage', roth: 'Roth' };
    const say = (o) => o.map(k => words[k] || k).join(' → ');
    const was = pi.withdrawalPriority || ['pretax', 'brokerage', 'roth'];
    if (say(was) !== say(controls.withdrawalPriority)) {
      moved.push({ kind: 'note', name: 'Withdrawal order', field: '',
                   from: say(was), to: say(controls.withdrawalPriority) });
    }
    pi = { ...pi, withdrawalPriority: controls.withdrawalPriority.slice() };
  }

  // Long-term care. Not a decision anyone makes, but the plan's single largest
  // tail risk, and 'stress' exists precisely to be tried against a plan that
  // looks comfortable without it.
  if (typeof controls.ltcModel === 'string' && controls.ltcModel
      && controls.ltcModel !== (pi.ltcModel || 'none')) {
    moved.push({ kind: 'note', name: 'Long-term care', field: '',
                 from: pi.ltcModel || 'none', to: controls.ltcModel });
    pi = { ...pi, ltcModel: controls.ltcModel };
  }

  // Survivor modelling is a property of the PLAN — it decides whether the
  // projection runs a death at all — so it belongs on pi. It is inert unless
  // the plan is married filing jointly, which the caller is told rather than
  // left to discover from a switch that does nothing.
  if (typeof controls.survivorModel === 'boolean') {
    pi = { ...pi, survivorModelEnabled: controls.survivorModel };
  }
  // The Social Security shortfall is an assumption about the plan's income,
  // so it goes on pi too: '' for full benefits, or a preset name.
  if (typeof controls.ssShortfall === 'string' && controls.ssShortfall !== (pi.ssShortfall || '')) {
    moved.push({ kind: 'note', name: 'Social Security', field: '',
                 from: pi.ssShortfall || 'full', to: controls.ssShortfall || 'full' });
    pi = { ...pi, ssShortfall: controls.ssShortfall };
  }

  // These two are projection OPTIONS, not plan facts. Guardrails are a rule
  // about how spending reacts to a bad year, and QCDs are switched off to price
  // what the strategy is worth rather than to change the plan's giving. Both are
  // returned as opts so the caller passes them to computeProjections — putting
  // them on pi would make them look like something the plan had been edited to
  // say.
  const opts = {};
  // Guardrails are a PLAN setting now (pi.spendingGuardrailsEnabled), so the
  // lever edits the plan like the survivor switch does: that way everything
  // that reads the composed plan — the health check's simulations, a saved
  // scenario, "make this the plan" — runs the same rule the page is showing.
  // The strategy itself, as a what-if: any of WITHDRAWAL_STRATEGIES. Kept in
  // step with the older guardrail flag so either field reads the same plan.
  if (typeof controls.withdrawalStrategy === 'string' && WITHDRAWAL_STRATEGIES.includes(controls.withdrawalStrategy)
      && controls.withdrawalStrategy !== withdrawalStrategyOf(pi)) {
    moved.push({ kind: 'note', name: 'Withdrawal strategy', field: '',
                 from: withdrawalStrategyOf(pi), to: controls.withdrawalStrategy });
    pi = { ...pi, withdrawalStrategy: controls.withdrawalStrategy,
           spendingGuardrailsEnabled: controls.withdrawalStrategy === 'guardrails' };
  }
  if (typeof controls.spendingGuardrails === 'boolean') {
    if (controls.spendingGuardrails !== !!pi.spendingGuardrailsEnabled) {
      moved.push({ kind: 'note', name: 'Spending guardrails', field: '',
                   from: pi.spendingGuardrailsEnabled ? 'on' : 'off', to: controls.spendingGuardrails ? 'on' : 'off' });
    }
    pi = { ...pi, spendingGuardrailsEnabled: controls.spendingGuardrails,
           withdrawalStrategy: controls.spendingGuardrails ? 'guardrails'
             : (withdrawalStrategyOf(pi) === 'guardrails' ? 'target' : pi.withdrawalStrategy) };
    if (Number.isFinite(controls.guardrailBandPct)) pi.guardrailBandPct = controls.guardrailBandPct;
    if (Number.isFinite(controls.guardrailAdjustPct)) pi.guardrailAdjustPct = controls.guardrailAdjustPct;
  }
  if (controls.qcd === false) opts.disableQCD = true;

  return { pi, accts, streams, opts, moved };
};

// ── CLAIMING SOCIAL SECURITY AT A DIFFERENT AGE ──────────────────────────────
// Changing a claim age is not just moving a start date. The benefit itself
// changes: claiming at 62 pays roughly 70% of the full amount and claiming at 70
// pays about 124%, and a slider that moved the date without repricing the cheque
// would show delayed claiming as pure loss — the years without income, none of
// the larger benefit that buys.
//
// The PIA is the invariant. A stream that carries one uses it; a stream that
// does not has one inferred by inverting the benefit it already quotes at the
// age it already starts, which is exactly what the Social Security tab does.
// Stated here once so a caller changing a claim age cannot get it wrong.
const streamsAtClaimAges = (streams, pi = {}, claims = {}) => {
  if (!Array.isArray(streams)) return [];
  const birthYearOf = (owner) => owner === 'spouse'
    ? (pi.spouseBirthYear || (BASE_TAX_YEAR - (pi.spouseAge || 0)))
    : (pi.myBirthYear || (BASE_TAX_YEAR - (pi.myAge || 0)));
  return streams.map(st => {
    if (!st || st.type !== 'social_security') return st;
    const owner = st.owner === 'spouse' ? 'spouse' : 'me';
    const claimAge = claims[owner];
    if (!Number.isFinite(claimAge) || claimAge === st.startAge) return st;
    const birthYear = birthYearOf(owner);
    // Monthly, because that is the unit both SSA and calculateSSBenefit use;
    // the stream stores an annual figure.
    const pia = st.pia > 0 ? st.pia
      : inferPiaFromBenefit((st.amount || 0) / 12, st.startAge, birthYear);
    const monthly = calculateSSBenefit(pia, claimAge, birthYear);
    return { ...st, startAge: claimAge, amount: monthly * 12, pia };
  });
};

// ── THE CLAIMING DECISION ────────────────────────────────────────────────────
// When to claim Social Security is the largest mostly-irreversible choice in a
// retirement plan, and the tab that analyses it sweeps a 296-cell grid in a
// worker. That is the right tool for exploring; it is the wrong tool for a
// document, which needs one answer and the handful of comparisons that justify
// it.
//
// So this runs a SMALL, targeted set — 62, full retirement age, and 70 for each
// person, plus whatever the plan is currently set to — and ranks them with
// compareClaimingScenarios, the same comparator the tab's table and winner tiles
// use. Nine projections for a couple, three for a single filer: fast enough to
// run synchronously while a report opens, and it cannot disagree with the tab
// about what "best" means.
//
// Everything is measured on ONE basis: each scenario is the same plan with only
// the claim ages repriced through streamsAtClaimAges, which recomputes the
// benefit from PIA rather than scaling the stored amount — the difference
// between modelling the decision and approximating it.
const claimingComparison = ({ pi, accts, streams, assets = [], events = [],
                              recurring = [], ages = null, heirTaxRate } = {}) => {
  if (!pi || !Array.isArray(streams)) return null;
  const married = pi.filingStatus === 'married_joint';
  const myBirth = pi.myBirthYear || (BASE_TAX_YEAR - (pi.myAge || 0));
  const spBirth = pi.spouseBirthYear || (BASE_TAX_YEAR - (pi.spouseAge || 0));

  const hasSS = (owner) => streams.some(s => s && s.type === 'social_security'
    && (s.owner === 'spouse' ? 'spouse' : 'me') === owner);
  if (!hasSS('me') && !(married && hasSS('spouse'))) return null;

  const planMy = pi.mySSClaimAge || getFullRetirementAge(myBirth);
  const planSp = pi.spouseSSClaimAge || getFullRetirementAge(spBirth);
  const uniq = (a) => [...new Set(a.filter(x => Number.isFinite(x)))].sort((x, y) => x - y);
  const myAges = uniq(ages || [62, getFullRetirementAge(myBirth), 70, planMy]);
  const spAges = married ? uniq(ages || [62, getFullRetirementAge(spBirth), 70, planSp]) : [null];

  const legacyAge = pi.legacyAge || 95;
  const rate = Number.isFinite(heirTaxRate) ? heirTaxRate : (pi.heirTaxRate ?? 0.25);

  const measure = (myClaimAge, spClaimAge) => {
    const claims = { me: myClaimAge };
    if (spClaimAge !== null) claims.spouse = spClaimAge;
    const priced = streamsAtClaimAges(streams, pi, claims);
    const p2 = { ...pi, mySSClaimAge: myClaimAge };
    if (spClaimAge !== null) p2.spouseSSClaimAge = spClaimAge;
    const proj = computeProjections(p2, accts, priced, assets, events, recurring);
    const short = planShortfall(proj, { retirementAge: pi.myRetirementAge });
    const legacy = afterTaxLegacyValue(proj, { legacyAge, heirTaxRate: rate });
    const retYears = proj.filter(r => r.myAge >= (pi.myRetirementAge ?? 0));
    // What the SURVIVOR keeps. The larger benefit is the one that continues, so
    // this is the number the lower earner lives on for the rest of their life —
    // and the reason delaying the HIGHER earner is worth more than the
    // break-even on their own lifespan suggests.
    // What the SURVIVOR keeps. survivorSSLoss returns the SMALLER benefit — the
    // one that stops — so the survivor lives on the larger, which is the whole
    // reason delaying the HIGHER earner is worth more than a break-even on their
    // own lifespan suggests. Measured in the last year both are alive, so the two
    // benefits are being compared at the same moment.
    // The row has to be one where BOTH are still alive. Filtering on
    // socialSecurity > 0 alone picks up survivor-only years, where the row
    // already carries just one benefit — subtracting the smaller from that
    // returns the smaller, which is the opposite of what the survivor keeps.
    const joint = proj.filter(r => (r.socialSecurity || 0) > 0
      && r.primaryAlive !== false && r.spouseAlive !== false);
    const ssRow = joint.length ? joint[joint.length - 1] : null;
    const lost = (married && ssRow) ? survivorSSLoss(priced, ssRow) : null;
    const survivorKeeps = (lost === null || !ssRow)
      ? null : Math.max(0, (ssRow.socialSecurity || 0) - lost);
    return {
      myClaimAge, spClaimAge,
      label: spClaimAge === null ? `Claim at ${myClaimAge}` : `${myClaimAge} / ${spClaimAge}`,
      // planShortfall.depletedYear is a projection ROW, not a number.
      // compareClaimingScenarios compares this numerically, so handing it the row
      // would have made every scenario tie on survival and rank on wealth alone.
      depletionAge: short.depletedYear ? (short.depletedYear.myAge ?? null) : null,
      fails: !!short.fails,
      afterTaxAtLegacy: legacy ? legacy.afterTax : 0,
      portfolioAtLegacy: Math.round(rowAtOrLast(proj, legacyAge).totalPortfolio || 0),
      lifetimeTax: Math.round(retYears.reduce((t, r) => t + (r.totalTax || 0), 0)),
      lifetimeSS: Math.round(retYears.reduce((t, r) => t + (r.socialSecurity || 0), 0)),
      lifetimeIRMAA: Math.round(retYears.reduce((t, r) => t + (r.irmaaSurcharge || 0), 0)),
      survivorBenefit: survivorKeeps === null ? null : Math.round(survivorKeeps),
      isPlan: myClaimAge === planMy && (spClaimAge === null || spClaimAge === planSp),
    };
  };

  const scenarios = [];
  myAges.forEach(a => spAges.forEach(b => scenarios.push(measure(a, b))));
  const ranked = [...scenarios].sort(compareClaimingScenarios);
  const best = ranked[0];
  const current = scenarios.find(s => s.isPlan) || null;
  return {
    scenarios, ranked, best, current,
    married, planMy, planSp,
    myFra: getFullRetirementAge(myBirth),
    spFra: married ? getFullRetirementAge(spBirth) : null,
    // What the recommendation is worth against the plan as saved. Null when the
    // plan already is the recommendation, which is a result worth stating rather
    // than dressing up as a zero.
    gain: (best && current && best !== current)
      ? { afterTax: best.afterTaxAtLegacy - current.afterTaxAtLegacy,
          tax: best.lifetimeTax - current.lifetimeTax,
          survivor: (best.survivorBenefit !== null && current.survivorBenefit !== null)
            ? best.survivorBenefit - current.survivorBenefit : null }
      : null,
  };
};

// ── MOVING A RETIREMENT AGE MOVES EVERYTHING TIED TO IT ──────────────────────
// A retirement age on its own is nearly inert: it decides when the withdrawal
// solver switches on and when spending changes shape, and nothing else. The
// figures that actually move a plan — how many years of salary are earned, how
// many years of deferrals go in, when a pension commences — live on the income
// streams and the accounts, each with its own age.
//
// So "retire two years later" is not one edit. Done as one edit it produces a
// plan that retires at 67 while the salary still stops at 64 and the 401(k)
// still stops taking money at 65: two years of neither working nor drawing,
// which is not a scenario anyone meant to model. The answer looks precise and
// describes nothing.
//
// This is the one place that rule lives. Only ages that sit exactly where the
// convention puts them are moved — a salary ending at retirementAge − 1, an
// account stopping at retirementAge, a pension commencing at retirementAge.
// Anything the user placed deliberately somewhere else is theirs and is left
// alone, and everything moved is reported so the caller can say what happened
// rather than silently rewriting a plan.
//
// Social Security is never moved. A claim age is its own decision with its own
// arithmetic, and people routinely retire at one age and claim at another.
const planAtRetirementAge = (pi = {}, accts = [], streams = [], target = {}) => {
  const moved = [];
  const nextPi = { ...pi };
  const deltas = {};

  ['me', 'spouse'].forEach(owner => {
    const key = owner === 'spouse' ? 'spouseRetirementAge' : 'myRetirementAge';
    const from = pi[key];
    const to = target[key];
    if (!Number.isFinite(to) || !Number.isFinite(from) || to === from) return;
    nextPi[key] = to;
    deltas[owner] = { from, to, delta: to - from };
  });

  if (!Object.keys(deltas).length) {
    return { pi: nextPi, accts: accts || [], streams: streams || [], moved };
  }

  const ownerOf = (row) => (row && row.owner === 'spouse') ? 'spouse' : 'me';

  const nextStreams = (streams || []).map(st => {
    if (!st) return st;
    const d = deltas[ownerOf(st)];
    if (!d) return st;
    // A claim age is not a retirement date.
    if (st.type === 'social_security') return st;
    if (st.type === 'earned_income') {
      // The convention is that salaries end at retirementAge − 1; some plans
      // put it on the retirement age itself. Both are recognised, nothing else.
      if (st.endAge === d.from - 1 || st.endAge === d.from) {
        const endAge = Math.max(st.startAge, st.endAge + d.delta);
        moved.push({ kind: 'stream', id: st.id, name: st.name, field: 'endAge',
                     from: st.endAge, to: endAge });
        return { ...st, endAge };
      }
      return st;
    }
    // A pension that commences at retirement follows retirement.
    if (st.startAge === d.from) {
      const startAge = Math.max(0, st.startAge + d.delta);
      moved.push({ kind: 'stream', id: st.id, name: st.name, field: 'startAge',
                   from: st.startAge, to: startAge });
      return { ...st, startAge };
    }
    return st;
  });

  // A conversion window that starts in the first year of retirement has to move
  // with retirement, or the plan converts in years the saver is still working —
  // at their full salary, which is the one thing the strategy exists to avoid.
  // An UNSET window already follows, because getDefaultRothConversionWindow
  // derives startAge from the retirement age; only an age someone set
  // explicitly, or that Apply wrote in from the optimizer, was left behind.
  const me = deltas.me;
  if (me) {
    const shiftAge = (v, label, field) => {
      if (v !== me.from) return v;
      const to = Math.max(0, v + me.delta);
      moved.push({ kind: 'conversion', id: null, name: label, field, from: v, to });
      return to;
    };
    const startBefore = nextPi.rothConversionStartAge;
    if (startBefore > 0) {
      nextPi.rothConversionStartAge = shiftAge(startBefore, 'Roth conversions', 'startAge');
      // Retiring later can push the start past a fixed end — usually the year
      // before RMDs, which does not move. A window that ends before it begins
      // converts nothing and says nothing about it, so carry the end along and
      // report that too rather than leaving an inverted window behind.
      const end = nextPi.rothConversionEndAge;
      if (end > 0 && nextPi.rothConversionStartAge > end) {
        const to = nextPi.rothConversionStartAge + (end - startBefore);
        moved.push({ kind: 'conversion', id: null, name: 'Roth conversions',
                     field: 'endAge', from: end, to });
        nextPi.rothConversionEndAge = to;
      }
    }
    if (Array.isArray(nextPi.rothConversionStages) && nextPi.rothConversionStages.length) {
      nextPi.rothConversionStages = nextPi.rothConversionStages.map((st, i) => {
        if (!st) return st;
        const label = st.label || `Conversion stage ${i + 1}`;
        const out = { ...st };
        if (st.startAge === me.from) out.startAge = shiftAge(st.startAge, label, 'startAge');
        if (st.endAge === me.from) out.endAge = shiftAge(st.endAge, label, 'endAge');
        return out;
      });
    }
  }

  const nextAccts = (accts || []).map(a => {
    if (!a) return a;
    const d = deltas[ownerOf(a)];
    if (!d) return a;
    // stopAge is EXCLUSIVE, so it sits on the retirement age itself.
    if (a.stopAge !== d.from) return a;
    const stopAge = Math.max(a.startAge ?? 0, a.stopAge + d.delta);
    moved.push({ kind: 'account', id: a.id, name: a.name, field: 'stopAge',
                 from: a.stopAge, to: stopAge });
    return { ...a, stopAge };
  });

  return { pi: nextPi, accts: nextAccts, streams: nextStreams, moved };
};

// ── RETIRING PART-WAY THROUGH A YEAR ─────────────────────────────────────────
// The app's convention is that salaries end at retirementAge − 1, so the
// retirement year is the first FULL year without pay. That is exactly right for
// someone who retires on 1 January and wrong for everyone else. Retiring in July
// means six months of salary, six months of pension, the FICA and the deferrals
// that follow from the first, and a withdrawal need and tax bill in that year
// that look like neither a working year nor a retired one.
//
// A retirement MONTH names the month the paycheque stops. Retiring at the start
// of month M means M−1 months of pay and 13−M months retired; the two fractions
// sum to 1 by construction, which is what keeps a mid-year pension hand-off from
// double-paying or short-paying the year.
//
// Month 1 (January) is the no-op: zero months of pay in the retirement year and
// a pension that runs the whole of it — precisely what the engine already did.
// Every existing plan is therefore unchanged, and P89 asserts that rather than
// asserting it in a comment.
//
// The salary stream is extended into the retirement year rather than the user
// being asked to move its endAge: the convention above puts endAge at
// retirementAge − 1, so a partial retirement year has nowhere to live until
// something makes room for it. Only a stream that ends exactly the year before
// retirement is extended — one the user deliberately ended earlier stays ended.
const retirementMonthOf = (pi = {}, owner) => {
  const m = owner === 'spouse' ? pi.spouseRetirementMonth : pi.myRetirementMonth;
  return Number.isFinite(m) ? Math.min(12, Math.max(1, Math.round(m))) : 1;
};
const retirementAgeForOwner = (pi = {}, owner) =>
  owner === 'spouse' ? (pi.spouseRetirementAge ?? 65) : (pi.myRetirementAge ?? 65);

const workedFractionOfYear = (month) => Math.min(1, Math.max(0, ((month || 1) - 1) / 12));
const retiredFractionOfYear = (month) => 1 - workedFractionOfYear(month);

// What a stream is worth in a given year once a mid-year retirement is taken
// into account: the multiplier to apply, and the end age to gate against.
// A joint earned-income stream follows the PRIMARY's month — it is one stream
// with one stop date, and splitting it by two different months would be
// inventing a second job nobody described.
const streamPartialYear = (stream, ownerAge, pi = {}) => {
  const plain = { fraction: 1, endAge: stream.endAge };
  if (!stream) return plain;
  const owner = stream.owner === 'spouse' ? 'spouse' : 'me';
  const month = retirementMonthOf(pi, owner);
  if (month <= 1) return plain;
  const retAge = retirementAgeForOwner(pi, owner);
  if (stream.type === 'earned_income' && stream.endAge === retAge - 1) {
    return {
      endAge: retAge,
      fraction: ownerAge === retAge ? workedFractionOfYear(month) : 1,
    };
  }
  if (stream.type === 'pension' && stream.startAge === retAge && ownerAge === retAge) {
    return { fraction: retiredFractionOfYear(month), endAge: stream.endAge };
  }
  return plain;
};

// ── WITHDRAWAL STRATEGIES ────────────────────────────────────────────────────
// How much a retiree takes from the portfolio each year. Two families:
//
// SPENDING-LED — the plan states what it spends and the engine finds the
// withdrawal that funds it, taxes included:
//   'target'     the plan's spending target, rising with inflation. The default.
//   'guardrails' that target, moved by Guyton-Klinger's decision rules (see
//                GUARDRAILS below).
//
// WITHDRAWAL-LED — the strategy sets the GROSS withdrawal, as the research
// defines each rule, and spending is whatever that withdrawal and the plan's
// other income buy once tax is paid. The plan's modelled costs — healthcare and
// long-term care, Medicare surcharges, recurring expense items and dated one-time
// expenses — are paid ON TOP of that budget, exactly as they sit on top of a
// spending target. So "spending" means the same thing under every strategy, and
// a year of nursing care does not read as a year the strategy spent nothing.
//   'constant' Bengen, "Determining Withdrawal Rates Using Historical Data",
//              J. Financial Planning, Oct 1994 — the "4% rule": the first year
//              takes the rate times the portfolio; every later year takes the
//              same dollars raised by inflation, whatever markets do.
//   'percent'  A fixed percentage of the portfolio each year. Never runs out;
//              spending moves with markets one for one.
//   'rmd'      Sun & Webb, "Should Households Base Asset Decumulation Strategies
//              on Required Minimum Distribution Tables?", Center for Retirement
//              Research, 2012: withdraw the portfolio divided by the IRS Uniform
//              Lifetime divisor for the owner's age. The table starts at 72; below
//              it the divisor is extended back at the table's own slope (0.9 a
//              year), so the rule starts low and rises — its known shape.
//   'vanguard' Vanguard's dynamic spending rule (Jaconetti, DiJoseph, Kinniry &
//              Zilbering, "From assets to income", Vanguard Research, 2020): the
//              rate times the portfolio, but the real change from last year is
//              held between a ceiling (+5%) and a floor (−2.5%).
//   'vpw'      Bogleheads' variable percentage withdrawal: the payment that would
//              spend the portfolio evenly (in real terms) to age 100, as the
//              Bogleheads tables do — or to the plan's last projected year if
//              that is later (a younger spouse can carry it past the planning
//              age) — at an expected real return: an annuity recomputed each
//              year on the actual balance. Age 100 is the method's own margin
//              for a long life and for late costs the payment does not see.
const VPW_PAYOUT_AGE = 100;   // Bogleheads' VPW spends down to age 100
const WITHDRAWAL_STRATEGIES = ['target', 'guardrails', 'constant', 'percent', 'rmd', 'vanguard', 'vpw'];
const WITHDRAWAL_LED = new Set(['constant', 'percent', 'rmd', 'vanguard', 'vpw']);
const withdrawalStrategyOf = (pi = {}) => (WITHDRAWAL_STRATEGIES.includes(pi.withdrawalStrategy)
  ? pi.withdrawalStrategy : (pi.spendingGuardrailsEnabled ? 'guardrails' : 'target'));
// The RMD rule's divisor: the Uniform Lifetime Table from 72, extended below it.
const rmdStrategyDivisor = (age) => {
  if (age >= 72) return RMD_FACTORS[Math.min(120, Math.floor(age))] || 1.9;
  return RMD_FACTORS[72] + (72 - age) * 0.9;
};
// The VPW payment rate: an annuity over n years at real return r.
const vpwRate = (years, realReturn) => {
  const n = Math.max(1, Math.round(years));
  const r = Number.isFinite(realReturn) ? realReturn : 0;
  if (Math.abs(r) < 1e-6) return 1 / n;
  return r / (1 - Math.pow(1 + r, -n));
};
// One year's gross withdrawal under a withdrawal-led strategy. `start` is the
// liquid portfolio at the start of the year; `prev` is last year's strategy
// withdrawal (null in the first retirement year); `infl` this year's inflation.
const strategyWithdrawal = (strategy, pi, { start, prev, infl, age, realReturn, endAge }) => {
  if (!(start > 0)) return 0;
  const rate = clampNum(pi.strategyRatePct, 0.005, 0.2, 0.04);
  switch (strategy) {
    case 'constant':
      return prev === null ? rate * start : Math.min(start, prev * (1 + infl));
    case 'percent':
      return rate * start;
    case 'rmd':
      return Math.min(start, start / rmdStrategyDivisor(age));
    case 'vanguard': {
      const target = rate * start;
      if (prev === null) return target;
      const up = clampNum(pi.vanguardCeilingPct, 0, 0.5, 0.05);
      const down = clampNum(pi.vanguardFloorPct, 0, 0.5, 0.025);
      const real = prev * (1 + infl);
      return Math.min(start, Math.max(real * (1 - down), Math.min(real * (1 + up), target)));
    }
    case 'vpw': {
      // One year past the planning age, so the planning age itself still ends
      // with a balance: a plan that spends its last dollar in its last year is
      // indistinguishable, to a simulation, from one that ran out.
      // Bogleheads' VPW tables pay out to age 100, leaving a margin for a long
      // life and for late costs (care, above all) that the payment does not see.
      // A plan that runs past 100 pays out to its own end.
      const horizon = Math.max(VPW_PAYOUT_AGE, Number.isFinite(endAge) ? endAge : (pi.legacyAge || MAX_AGE));
      const years = horizon - age + 2;
      return Math.min(start, start * vpwRate(years, realReturn));
    }
    default: return null;
  }
};

// One line saying what a plan's strategy does, in words, for the plan summary
// and anywhere else that has to name it.
const withdrawalStrategySummary = (pi = {}) => {
  const pct = (v) => `${Math.round(v * 1000) / 10}%`;
  const rate = clampNum(pi.strategyRatePct, 0.005, 0.2, 0.04);
  switch (withdrawalStrategyOf(pi)) {
    case 'constant': return `${pct(rate)} of the portfolio in the first retirement year, then the same dollars plus inflation (Bengen's 4% rule)`;
    case 'percent': return `${pct(rate)} of the portfolio each year`;
    case 'rmd': return 'the portfolio divided by the IRS life-expectancy divisor for your age';
    case 'vanguard': return `${pct(rate)} of the portfolio, moving at most +${pct(clampNum(pi.vanguardCeilingPct, 0, 0.5, 0.05))} / −${pct(clampNum(pi.vanguardFloorPct, 0, 0.5, 0.025))} a year after inflation (Vanguard dynamic spending)`;
    case 'vpw': return 'an annuity-style payment that spends the portfolio evenly to age 100 (variable percentage withdrawal)';
    case 'guardrails': return 'your spending target, adjusted by Guyton-Klinger guardrails';
    default: return 'your spending target, rising with inflation';
  }
};

// ── GUARDRAILS: GUYTON-KLINGER DECISION RULES ────────────────────────────────
// Guyton & Klinger, "Decision Rules and Maximum Initial Withdrawal Rates",
// Journal of Financial Planning, March 2006 (building on Guyton 2004). Their
// rules, and how each is carried here:
//
//   Withdrawal (inflation) rule — the withdrawal rises with inflation each year,
//     EXCEPT that there is no raise in a year following a negative portfolio
//     return when the current withdrawal rate is above the initial one; a
//     skipped raise is never made up. Their tests also capped the raise at 6%.
//   Capital preservation rule — when the current withdrawal rate rises more
//     than 20% above the initial rate, cut the withdrawal 10%. Not applied in
//     the final 15 years of the distribution period, when the portfolio no
//     longer needs protecting for the long run.
//   Prosperity rule — when it falls more than 20% below, raise it 10%.
//   Portfolio management rule — which ASSET CLASS funds the withdrawal after
//     good and bad years. Not modelled: this engine grows accounts, not asset
//     classes, and the withdrawal order already decides which account pays.
//
// Two places this engine has to translate the paper rather than copy it:
//
//   1. It is spending-led. The paper moves a withdrawal; here the reader sets a
//      spending target and the solver finds the withdrawal (taxes, Social
//      Security and everything else included). So a guardrail is a DOLLAR
//      adjustment to spending, sized as a share of the PORTFOLIO withdrawal —
//      "cut the withdrawal 10%", not "cut spending 10%". With Social Security
//      covering half the budget, a 10% cut to total spending would be a 20% cut
//      to the withdrawal: twice what the research tested. The adjustment then
//      rides inflation like the spending it modifies, and a skipped raise stays
//      skipped, as the paper says.
//
//   2. The paper's retiree has no other income, so one initial rate is the
//      right target for life. A real plan's withdrawals are SHAPED: heavy in a
//      bridge before Social Security or a pension starts, lighter after. Held to
//      the first-year rate, the drop when Social Security arrives reads as a
//      windfall, and the prosperity rule raises spending 10% a year until the
//      portfolio is back to bridge-level withdrawals — spending the money the
//      plan counted on for later. So by default ('schedule') the target is the
//      plan's OWN expected rate for each year, taken from the same plan run at
//      its expected returns: the guardrails move when markets beat or trail the
//      plan, never because the plan's income changed as scheduled. With the
//      expected returns themselves nothing trips, which is the point — the plan
//      is the path. 'classic' keeps the paper's single first-year rate.
//
// The rate each year is the paper's: last year's portfolio withdrawal (spending
// only — an excess RMD is reinvested, not spent) raised by this year's
// inflation, over the portfolio at the start of the year.
const GUARDRAIL_DEFAULTS = {
  bandPct: 0.20, adjustPct: 0.10, sunsetYears: 15,
  inflationRule: true, inflationCapPct: 0.06, floorPct: 0, target: 'schedule',
};
const clampNum = (v, lo, hi, dflt) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt);
// The plan's own rule, read off personalInfo, with every field bounded.
const guardrailRuleOfPlan = (pi = {}) => ({
  bandPct: clampNum(pi.guardrailBandPct, 0.05, 0.5, GUARDRAIL_DEFAULTS.bandPct),
  adjustPct: clampNum(pi.guardrailAdjustPct, 0.01, 0.5, GUARDRAIL_DEFAULTS.adjustPct),
  sunsetYears: clampNum(pi.guardrailSunsetYears, 0, 40, GUARDRAIL_DEFAULTS.sunsetYears),
  inflationRule: pi.guardrailInflationRule !== false,
  inflationCapPct: clampNum(pi.guardrailInflationCapPct, 0, 0.5, GUARDRAIL_DEFAULTS.inflationCapPct),
  floorPct: clampNum(pi.guardrailFloorPct, 0, 1, GUARDRAIL_DEFAULTS.floorPct),
  target: pi.guardrailTarget === 'classic' ? 'classic' : 'schedule',
});
// Which rule a projection runs under. opts.spendingRule === false switches
// guardrails off whatever the plan says (a what-if, a comparison); an object
// switches them on with its fields over the plan's; otherwise the plan decides.
const resolveSpendingRule = (pi = {}, opts = {}) => {
  if (opts.spendingRule === false) return null;
  if (opts.spendingRule && typeof opts.spendingRule === 'object') {
    const base = guardrailRuleOfPlan(pi);
    const o = opts.spendingRule;
    return {
      ...base,
      ...(Number.isFinite(o.bandPct) ? { bandPct: clampNum(o.bandPct, 0.05, 0.5) } : {}),
      ...(Number.isFinite(o.adjustPct) ? { adjustPct: clampNum(o.adjustPct, 0.01, 0.5) } : {}),
      ...(Number.isFinite(o.sunsetYears) ? { sunsetYears: clampNum(o.sunsetYears, 0, 40) } : {}),
      ...(typeof o.inflationRule === 'boolean' ? { inflationRule: o.inflationRule } : {}),
      ...(Number.isFinite(o.inflationCapPct) ? { inflationCapPct: clampNum(o.inflationCapPct, 0, 0.5) } : {}),
      ...(Number.isFinite(o.floorPct) ? { floorPct: clampNum(o.floorPct, 0, 1) } : {}),
      ...(o.target === 'classic' || o.target === 'schedule' ? { target: o.target } : {}),
      ...(o.targetRates && typeof o.targetRates === 'object' ? { targetRates: o.targetRates } : {}),
      ...(o.initialWithdrawalRate > 0 ? { initialWithdrawalRate: o.initialWithdrawalRate } : {}),
    };
  }
  return withdrawalStrategyOf(pi) === 'guardrails' ? guardrailRuleOfPlan(pi) : null;
};
// The withdrawal portion a guardrail acts on: what left the portfolio to be
// spent (an excess RMD is forced out and reinvested, so it is not spending).
const spendingWithdrawalOf = (row) => Math.max(0, ((row && row.portfolioWithdrawal) || 0) - ((row && row.excessRMD) || 0));
// The plan's expected guardrail rate for each age, measured exactly as the
// guardrail measures a live year, from a run at the plan's expected returns
// with guardrails off. Keyed by age. Computed once per Monte Carlo job by the
// worker and handed in, so a thousand simulations do not each recompute it.
const guardrailTargetRates = (rows, pi = {}) => {
  const out = {};
  for (let k = 1; k < (rows || []).length; k++) {
    const prev = rows[k - 1], row = rows[k];
    if (!(prev.totalPortfolio > 0)) continue;
    const infl = pi.inflationRate ?? 0.03;
    out[row.myAge] = spendingWithdrawalOf(prev) * (1 + infl) / prev.totalPortfolio;
  }
  return out;
};

function computeProjections(pi, accts, streams, assetList, events = [], recurringExpensesList = [], currentYearArg, opts = {}) {
  // currentYear used to be captured from RetirementPlanner's closure. It's now an
  // explicit parameter (with a fallback) so this function can be moved to module
  // scope and run in a Web Worker.
  const currentYear = currentYearArg !== undefined ? currentYearArg : new Date().getFullYear();
  // opts.yearOverrides: optional array indexed by yearsFromNow (0 = currentYear).
  // Each slot is null/undefined (use deterministic cagr + pi.inflationRate) or
  // { marketReturn, inflation } to drive Monte Carlo / historical sequence runs.
  const yearOverrides = opts.yearOverrides;
  // Guyton-Klinger guardrails — see GUARDRAILS above. From the plan
  // (pi.spendingGuardrailsEnabled) unless opts.spendingRule overrides it: an
  // object switches them on (Monte Carlo's own test, a what-if), false off.
  // A withdrawal-led strategy decides spending itself, so guardrails never run
  // on top of one (a Monte Carlo test switch included).
  const strategy = withdrawalStrategyOf(pi);
  const withdrawalLed = WITHDRAWAL_LED.has(strategy);
  const spendingRule = withdrawalLed ? null : resolveSpendingRule(pi, opts);
  let strategyPrevDraw = null;   // last year's strategy withdrawal
  // The plan's last projected age (in the primary's years) — past the planning
  // age when a younger spouse outlives it. VPW spends down to it, and
  // Guyton-Klinger's "no cuts in the final years" counts back from it.
  const planEndAge = (pi.myAge || 0) + getPlanningHorizonYears(pi);
  let strategyRealReturn = null; // VPW's expected real return, fixed at retirement
  // ── CONVERSION GUARDRAIL ────────────────────────────────────────────────────
  // The spending guardrail below throttles what you SPEND when the portfolio
  // falls behind. This does the same for what you CONVERT, and for a sharper
  // reason: a conversion is a discretionary, irreversible tax payment funded by
  // selling assets. Making it in a down market sells shares cheap and removes
  // the very ones that would have carried the recovery — the textbook
  // sequence-of-returns wound, self-inflicted.
  //
  // The trigger is the prior year's INVESTMENT RETURN, not the portfolio balance.
  // That distinction was not obvious and the first attempt got it wrong: a plan
  // drawing spending and paying conversion tax sees its balance fall on a
  // perfectly smooth return path, so a balance test fires on the plan's own
  // intentional drawdown and throttles conversions in years when nothing went
  // wrong at all. The return is the only signal that isolates "the market went
  // against me" from "I am spending my money as planned".
  let conversionThrottled = false; // whether this year's conversion was cut
  let guardrailMultiplier = 1;  // this year's spending ÷ the plan's (reported)
  let guardrailAdjustment = 0;  // nominal $ added to (or, negative, cut from) spending
  let guardrailAnchorRate = (spendingRule && spendingRule.initialWithdrawalRate > 0)
    ? spendingRule.initialWithdrawalRate : null;
  let guardrailPrevYear = null; // last pushed year row (for prior-year rate)
  // The plan's own expected rate by age ('schedule' target). At the plan's
  // expected returns the live rates ARE these, so guardrails never trip, and
  // the run is left alone rather than paying for a second projection to prove
  // it. Driven by other returns (Monte Carlo, a historical sequence, a stress
  // test) the path comes from the caller, or is computed here once.
  let guardrailTargets = null;
  if (spendingRule && spendingRule.target === 'schedule') {
    if (spendingRule.targetRates) guardrailTargets = spendingRule.targetRates;
    else if (Array.isArray(opts.yearOverrides) && opts.yearOverrides.some(Boolean)) {
      const plain = computeProjections(pi, accts, streams, assetList, events, recurringExpensesList, currentYearArg,
        { ...opts, yearOverrides: undefined, spendingRule: false });
      guardrailTargets = guardrailTargetRates(plain, pi);
    }
  }
  let prevYearRow = null;       // last pushed row, tracked unconditionally
  // Before anything reads them: blank or non-numeric money fields become zero
  // instead of NaN, and an account with no contribution window funds nothing
  // at all, which is never what the row means. See the two helpers above.
  ({ pi, accts, streams } = sanitizePlanInputs(pi, accts, streams));
  // The survivor's money is tested through the planning age, not just to an
  // average lifespan (see plannedLifespans). Drawn lifespans are left alone.
  if (!opts.lifespansDrawn) pi = plannedLifespans(pi);
  accts = normalizeContributionWindow(accts, pi);
  const years = [];
  let accountBalances = accts.reduce((acc, account) => ({ ...acc, [account.id]: account.balance }), {});
  // Each Roth as layers — basis, dated conversion tranches, earnings — so a
  // draw can be priced in statutory order. See rothLayersFor.
  const rothLayers = rothLayersFor(accts);
  // Annuity purchases: what each annuity stream has actually been funded to
  // (a fraction, 1 when the premium was met in full), and the after-tax basis
  // still to be recovered on a non-qualified contract.
  const annuityState = {};
  streams.forEach(st => {
    const p = annuityPurchaseOf(st);
    annuityState[st.id] = p
      ? { funded: 0, basisRemaining: 0, purchased: false, qualified: p.fundedFrom === 'pretax' }
      : { funded: 1, basisRemaining: 0, purchased: true, qualified: st.fundedFrom === 'pretax' || st.qualified === true };
  });
  
  // Track reinvested excess RMDs when no brokerage account exists
  // This prevents excess RMDs from vanishing — they grow at a conservative rate
  let excessReinvestmentPool = 0;
  const reinvestmentGrowthRate = 0.06; // Conservative brokerage-like return
  
  // Planning horizon in years. Covers the YOUNGER spouse when married, so a plan
  // is never truncated before the person who has to live off it reaches
  // legacyAge (see getPlanningHorizonYears).
  const horizonYears = getPlanningHorizonYears(pi);

  // Pre-calculate inflation factors for better performance.
  // Cumulative product so per-year overrides (MC / historical) can replace
  // pi.inflationRate one year at a time. When yearOverrides is absent, this is
  // mathematically identical to Math.pow(1 + pi.inflationRate, i).
  const maxYears = horizonYears + 1;
  const inflationFactors = new Array(maxYears);
  inflationFactors[0] = 1;
  for (let i = 1; i < maxYears; i++) {
    const yrInflation = (yearOverrides && yearOverrides[i - 1])
      ? yearOverrides[i - 1].inflation
      : pi.inflationRate;
    inflationFactors[i] = inflationFactors[i - 1] * (1 + yrInflation);
  }
  
  // ── SURVIVOR MODELING STATE ───────────────────────────────────────────────────
  // Track whether each spouse is alive. When one dies, their income stops,
  // filing status changes, and the survivor gets the higher SS benefit.
  const survivorEnabled = pi.survivorModelEnabled && pi.filingStatus === 'married_joint';
  let primaryAlive = true;
  let spouseAlive = true;
  let yearOfFirstDeath = null;        // Calendar year when first spouse dies
  let survivorSSBenefit = 0;          // The higher SS benefit the survivor inherits
  let deceasedSSBenefit = 0;          // The SS benefit that stopped
  // Cache original SS amounts for survivor benefit calculation (in today's dollars)
  // ── SPOUSAL TOP-UP ──────────────────────────────────────────────────────────
  // Applied here, once, by raising each SS stream's amount to the greater of the
  // person's own benefit and their spousal entitlement. Doing it at the stream
  // level rather than inside the year loop means COLA, the today's-dollars flag,
  // taxation and the survivor rules all keep working unchanged — they simply see
  // the correct benefit.
  //
  // It also composes correctly with survivorship without special-casing: the
  // survivor rule already pays the GREATER of the survivor's own benefit and the
  // deceased's. A widow(er) who had been drawing 50% steps up to 100%, because
  // the deceased's benefit is necessarily the larger of the two.
  //
  // Requires a PIA on both streams. Streams built by the wizard carry one; a
  // hand-entered stream may not, and without the worker's PIA there is nothing
  // to take half of, so the top-up is skipped rather than guessed at.
  if (pi.filingStatus === 'married_joint') {
    const applySpousal = (stream, otherStream, birthYear) => {
      if (!stream || !otherStream || !otherStream.pia) return;
      const spousalMonthly = calculateSpousalBenefit(otherStream.pia, stream.startAge, birthYear);
      const spousalAnnual = spousalMonthly * 12;
      if (spousalAnnual > (stream.amount || 0)) {
        stream.spousalTopUp = spousalAnnual - (stream.amount || 0);
        stream.amount = spousalAnnual;
      }
    };
    // Copy first — callers reuse their stream objects across scenarios (the
    // Sensitivity and Monte Carlo tabs run the engine dozens of times on the same
    // array), and a top-up applied in place would compound on every run.
    const idxMe = streams.findIndex(s => s.type === 'social_security' && s.owner === 'me');
    const idxSp = streams.findIndex(s => s.type === 'social_security' && s.owner === 'spouse');
    if (idxMe >= 0 || idxSp >= 0) {
      streams = streams.slice();
      if (idxMe >= 0) streams[idxMe] = { ...streams[idxMe] };
      if (idxSp >= 0) streams[idxSp] = { ...streams[idxSp] };
      const me = idxMe >= 0 ? streams[idxMe] : null;
      const sp = idxSp >= 0 ? streams[idxSp] : null;
      const myBirth = pi.myBirthYear || (currentYear - (pi.myAge || 0));
      const spBirth = pi.spouseBirthYear || (currentYear - (pi.spouseAge || 0));
      applySpousal(me, sp, myBirth);
      applySpousal(sp, me, spBirth);
    }
  }

  const primarySSStream = streams.find(s => s.type === 'social_security' && s.owner === 'me');
  const spouseSSStream = streams.find(s => s.type === 'social_security' && s.owner === 'spouse');
  const primarySSAmount = primarySSStream ? primarySSStream.amount : 0;
  const spouseSSAmount = spouseSSStream ? spouseSSStream.amount : 0;

  // streamColaYears / streamAmountAtAge are at module scope (see above) so the
  // Withdrawals tab can share the exact same COLA rule instead of re-deriving it.

  // MAGI by projection year (index = yearsFromNow). IRMAA in year t is based on
  // MAGI from year t−2 (the real Medicare lookback); for the first two years we
  // have no history and fall back to the current-year approximation.
  const magiByYear = [];

  for (let year = currentYear; year <= currentYear + horizonYears; year++) {
    // The RMD divisor is applied to the balance on the PRIOR December 31 (IRC
    // §401(a)(9); Treas. Reg. §1.401(a)(9)-5). At the top of the loop
    // accountBalances is exactly that — last year's closing figure, or the
    // entered balance in year 0 — and nothing has been added yet. Captured here
    // because this year's contributions land on accountBalances before the RMD
    // block runs, and computing the RMD after them overstated it for anyone
    // still contributing past their required beginning date.
    const priorYearEndBalances = { ...accountBalances };
    let solverResidual = 0, solverIterations = 0;
    let conversionSaving = 0;     // premium a conversion saved, returned to savings
    let conversionBillUnpaid = 0; // tax on a conversion that the portfolio could not cover
    // Bracket-fill withdrawal order for the year: sized before the solver, read
    // by the executor. Empty bracket means the plain priority order applies.
    let yearBracketFill = { bracket: '', room: 0 };
    const myAge = pi.myAge + (year - currentYear);
    const spouseAge = pi.spouseAge + (year - currentYear);
    const yearsFromNow = year - currentYear;
    // Years of tax-table indexing for THIS calendar year. See BASE_TAX_YEAR: the
    // tables are 2026 dollars, so they index from 2026, not from whenever the app
    // happens to be running. Equal to yearsFromNow only during 2026 — which is
    // exactly why the difference went unnoticed. Every call that reads a tax
    // table (brackets, deductions, FICA wage base, IRMAA tiers, LTCG thresholds,
    // the SS earnings-test limit, ACA FPL) takes this; everything measured from
    // today in today's dollars (spending, COLA, asset growth, healthcare) keeps
    // taking yearsFromNow.
    const taxIndexYears = year - BASE_TAX_YEAR;
    // IRMAA 2-year MAGI lookback: this year's surcharge is FIXED by income from
    // two years ago — it does not respond to this year's withdrawals or
    // conversions (those hit the surcharge two years from now). null = no
    // history yet (first two projection years) → current-year approximation.
    const irmaaLookbackMAGI = yearsFromNow >= 2 ? magiByYear[yearsFromNow - 2] : null;
    
    // ── SURVIVOR EVENT CHECK ────────────────────────────────────────────────────
    // Detect death events and update survivor state for this year
    let survivorEvent = null; // 'primary_died' | 'spouse_died' | null (only in the year it happens)
    if (survivorEnabled) {
      // Death triggers in the year the person reaches their life-expectancy age:
      // they are not alive for income, RMDs, or SS in that year (B2).
      if (primaryAlive && myAge >= pi.myLifeExpectancy) {
        primaryAlive = false;
        if (!yearOfFirstDeath) yearOfFirstDeath = year;
        survivorEvent = 'primary_died';
        deceasedSSBenefit = primarySSAmount;
        survivorSSBenefit = spouseSSAmount;
      }
      if (spouseAlive && spouseAge >= pi.spouseLifeExpectancy) {
        spouseAlive = false;
        if (!yearOfFirstDeath) yearOfFirstDeath = year;
        survivorEvent = survivorEvent ? 'both_died' : 'spouse_died';
        deceasedSSBenefit = spouseSSAmount;
        survivorSSBenefit = primarySSAmount;
      }
    }

    // Effective filing status: changes after a spouse dies.
    // Year of death: MFJ (joint final return). Year 1+: Single.
    // Qualifying Surviving Spouse (MFJ brackets for 2 more years) requires a
    // dependent child per IRC §2(a) — not modeled here since retirement plans
    // rarely have dependents (B3).
    let effectiveFilingStatus = pi.filingStatus;
    if (survivorEnabled && yearOfFirstDeath && (primaryAlive !== spouseAlive)) {
      const yearsSinceDeath = year - yearOfFirstDeath;
      if (yearsSinceDeath >= 1) {
        effectiveFilingStatus = 'single';
      }
    }
    if (survivorEnabled && !primaryAlive && !spouseAlive) {
      // Both deceased — no more projections needed, but we'll still calculate for the record
      effectiveFilingStatus = 'single';
    }

    // Living members of the tax household who have reached 65. Drives BOTH the
    // age-65 federal deductions and Medicare eligibility — the predicate is
    // identical, so it lives in one place rather than being re-derived at each
    // of the three sites that used to compute it independently.
    // Count LIVING household members who have reached 65. Gated on whether the
    // plan has a spouse at all (pi.filingStatus), NOT on the effective status:
    // once the first spouse dies the survivor files single, and keying off the
    // effective status meant they satisfied neither branch — a surviving spouse
    // silently lost their own age-65 additional standard deduction and their
    // Medicare/IRMAA eligibility for the rest of the projection.
    const planHasSpouse = pi.filingStatus === 'married_joint' || pi.filingStatus === 'married_separate';
    // Who Medicare is billing: only people actually alive. A decedent is not
    // billed premiums for a year they did not live through.
    let age65Count = 0;
    if (primaryAlive && myAge >= 65) age65Count++;
    if (planHasSpouse && spouseAlive && spouseAge >= 65) age65Count++;

    // Who the TAX RETURN covers, which is not the same set in the year of a
    // death: the final return still includes the decedent, and their age-65
    // additional standard deduction still applies. Counting only the living
    // dropped it in that year. (The engine deliberately gives a decedent no
    // income in their death year — see the survivor block above — so this affects
    // the deduction alone, never their income.)
    const diedThisYear = { primary: survivorEvent === 'primary_died' || survivorEvent === 'both_died',
                           spouse: survivorEvent === 'spouse_died' || survivorEvent === 'both_died' };
    let age65OnReturn = 0;
    if ((primaryAlive || diedThisYear.primary) && myAge >= 65) age65OnReturn++;
    if (planHasSpouse && (spouseAlive || diedThisYear.spouse) && spouseAge >= 65) age65OnReturn++;

    // Federal deduction opts for this year. `magi` is supplied per call site,
    // since the senior deduction phases out on MAGI and the various tax bases
    // (with/without capital gains, pre/post conversion) differ.
    const fedOpts = (magiForPhaseout) => ({ age65Count: age65OnReturn, taxYear: year, magi: magiForPhaseout });

    // Penalized share of a distribution from a given account this year (§72(t)).
    // Resolves the owner's age and retirement age, then defers to the shared rule.
    const penaltyShareFor = (account) => {
      const ownerAge = account.owner === 'spouse' ? spouseAge : myAge;
      const ownerRetirementAge = account.owner === 'spouse'
        ? (pi.spouseRetirementAge ?? pi.myRetirementAge) : pi.myRetirementAge;
      return earlyWithdrawalPenaltyShare(account, ownerAge, ownerRetirementAge, !!pi.sepp72tEnabled);
    };

    // Use pre-calculated inflation factor
    const inflationFactor = inflationFactors[yearsFromNow] || Math.pow(1 + pi.inflationRate, yearsFromNow);
    // Survivor spending step-down: when exactly one spouse is alive under survivor
    // modeling, the household spends a fraction of the couple's target (default 75%).
    // A single person's fixed costs don't halve, so this is a haircut, not a split.
    const survivorActive = survivorEnabled && (primaryAlive !== spouseAlive);
    // Nobody left. The only reason a year with no living member exists at all is
    // to record the second death, and a household with no members has no
    // spending target. survivorActive asks whether EXACTLY ONE spouse is alive,
    // so an empty household answered 'no' and fell through to the couple's FULL
    // target: the final year restored the quarter the survivor factor had taken
    // off and drew it from the portfolio, spending a year's money on nobody. It
    // inflated lifetime tax and lifetime withdrawals and showed in the table as
    // a real spending year. Both flags only ever flip under survivor modelling,
    // so this cannot fire on a plan that does not model deaths.
    const householdAlive = primaryAlive || spouseAlive;
    const spendFactor = !householdAlive ? 0
      : survivorActive ? (pi.survivorSpendingFactor ?? 0.75) : 1;
    // Spending-phase multiplier (go-go/slow-go/no-go) applies to BASE spending
    // only — recurring expense items carry their own age windows, and healthcare
    // is modeled separately (and typically rises while discretionary falls).
    const phaseMultiplier = getSpendingPhaseMultiplier(pi, myAge);

    // ── GUARDRAILS (Guyton-Klinger) ───────────────────────────────────────────
    // Decided at the start of each retirement year after the first, on last
    // year's withdrawal, in the order the paper applies them: the inflation
    // rule sets this year's planned withdrawal, then the rate that withdrawal
    // implies is held against the target band.
    let guardrailEvent;     // 'cut' | 'raise' | undefined
    let guardrailInflation; // 'skipped' | 'capped' | undefined
    let guardrailRate, guardrailTargetRate;
    const planSpending = pi.desiredRetirementIncome * inflationFactor * spendFactor * phaseMultiplier;
    if (spendingRule && guardrailAnchorRate !== null && guardrailPrevYear
        && householdAlive && guardrailPrevYear.totalPortfolio > 0) {
      const infl = yearsFromNow > 0 && inflationFactors[yearsFromNow] && inflationFactors[yearsFromNow - 1]
        ? inflationFactors[yearsFromNow] / inflationFactors[yearsFromNow - 1] - 1 : (pi.inflationRate ?? 0.03);
      const wPrev = spendingWithdrawalOf(guardrailPrevYear);
      const start = guardrailPrevYear.totalPortfolio;
      // Adjustments already made are real: they ride inflation like spending.
      guardrailAdjustment *= (1 + infl);
      const scheduled = guardrailTargets ? guardrailTargets[myAge] : undefined;
      guardrailTargetRate = spendingRule.target === 'schedule'
        ? (Number.isFinite(scheduled) && scheduled > 0 ? scheduled : null)
        : guardrailAnchorRate;
      // Withdrawal rule. A skipped or capped raise comes off the portfolio-funded
      // part only, and is never made up.
      let raise = infl;
      if (guardrailTargetRate !== null && spendingRule.inflationRule
          && (guardrailPrevYear.marketReturn ?? 0) < 0 && wPrev * (1 + infl) / start > guardrailTargetRate) {
        raise = 0;
        guardrailInflation = 'skipped';
      } else if (spendingRule.inflationCapPct > 0 && infl > spendingRule.inflationCapPct) {
        raise = spendingRule.inflationCapPct;
        guardrailInflation = 'capped';
      }
      if (raise < infl) guardrailAdjustment -= (infl - raise) * wPrev;
      const planned = wPrev * (1 + raise);
      guardrailRate = planned / start;
      if (guardrailTargetRate !== null) {
        const yearsLeft = planEndAge - myAge;
        if (guardrailRate > guardrailTargetRate * (1 + spendingRule.bandPct)) {
          // Capital preservation: not in the final years of the plan.
          if (yearsLeft >= spendingRule.sunsetYears) {
            guardrailAdjustment -= spendingRule.adjustPct * planned;
            guardrailEvent = 'cut';
          }
        } else if (guardrailRate < guardrailTargetRate * (1 - spendingRule.bandPct)) {
          guardrailAdjustment += spendingRule.adjustPct * planned;
          guardrailEvent = 'raise';
        }
      }
      // A floor, if the plan sets one: spending never goes below that share of
      // the plan's own figure. The adjustment is clamped too, so the floor does
      // not quietly bank a deeper cut that surfaces the moment spending rises.
      const floor = (spendingRule.floorPct || 0) * planSpending;
      if (planSpending + guardrailAdjustment < floor) guardrailAdjustment = floor - planSpending;
    }
    // `let`: a withdrawal-led strategy replaces it, once the withdrawal's net is
    // known (see the solver).
    let desiredIncome = spendingRule
      ? Math.max(0, planSpending + guardrailAdjustment) : planSpending;
    guardrailMultiplier = planSpending > 0 ? desiredIncome / planSpending : 1;

    // ── WITHDRAWAL-LED STRATEGY: this year's gross withdrawal ─────────────────
    let strategyDraw = null;
    if (withdrawalLed && myAge >= pi.myRetirementAge && householdAlive) {
      const startBal = prevYearRow ? prevYearRow.totalPortfolio
        : accts.reduce((sum, a) => sum + ((isPreTaxAccount(a.type) || isRothAccount(a.type)
            || isBrokerageAccount(a.type) || isHSAAccount(a.type)) ? Math.max(0, accountBalances[a.id] || 0) : 0), 0);
      const infl = yearsFromNow > 0 && inflationFactors[yearsFromNow] && inflationFactors[yearsFromNow - 1]
        ? inflationFactors[yearsFromNow] / inflationFactors[yearsFromNow - 1] - 1 : (pi.inflationRate ?? 0.03);
      if (strategyRealReturn === null) {
        // VPW's return: the plan's own, fixed at retirement so a simulation's
        // good or bad year cannot move the assumption it is judged against.
        strategyRealReturn = Number.isFinite(pi.vpwRealReturn) ? pi.vpwRealReturn
          : ((prevYearRow && Number.isFinite(prevYearRow.weightedCAGR) ? prevYearRow.weightedCAGR : 0.06) - (pi.inflationRate ?? 0.03));
      }
      strategyDraw = strategyWithdrawal(strategy, pi, {
        start: startBal, prev: strategyPrevDraw, infl, age: myAge, realReturn: strategyRealReturn, endAge: planEndAge });
      strategyPrevDraw = strategyDraw;
    }
    
    // ── ANNUITY PURCHASES ──────────────────────────────────────────────────────
    // At the owner's purchase age the premium leaves the chosen account type
    // (largest balance first). Pre-tax money moves as a rollover — no tax, and
    // the RMD base shrinks with the balance, which is the point of a QLAC.
    // Brokerage money is sold at the account's cost basis, and the gain is
    // taxed with this year's asset sales. Roth money moves tax-free. A premium
    // the account cannot cover is funded pro rata, and the payout scales with
    // it. Recorded before the income loop so an immediate annuity pays in its
    // purchase year.
    let annuityPremiumThisYear = 0, annuityFundingGain = 0;
    const annuityEventsThisYear = [];
    streams.forEach(st => {
      const p = annuityPurchaseOf(st);
      const state = annuityState[st.id];
      if (!p || !state || state.purchased) return;
      const ownerAge = st.owner === 'spouse' ? spouseAge : myAge;
      const ownerAlive = st.owner === 'spouse' ? spouseAlive : primaryAlive;
      if (ownerAge < p.purchaseAge) return;
      state.purchased = true;
      if (!ownerAlive) return; // nobody left to buy it
      const premiumNominal = st.todaysDollars ? p.premium * inflationFactor : p.premium;
      const isType = p.fundedFrom === 'pretax' ? isPreTaxAccount : p.fundedFrom === 'roth' ? isRothAccount : isBrokerageAccount;
      const sources = accts.filter(a => isType(a.type) && (accountBalances[a.id] || 0) > 0)
        .sort((a, b) => (accountBalances[b.id] || 0) - (accountBalances[a.id] || 0));
      let need = premiumNominal, paid = 0;
      for (const a of sources) {
        if (need <= 0) break;
        const take = Math.min(accountBalances[a.id], need);
        accountBalances[a.id] -= take; need -= take; paid += take;
        if (isBrokerageAccount(a.type)) {
          const basisPct = (a.costBasisPercent !== undefined && a.costBasisPercent !== null) ? a.costBasisPercent : BROKERAGE_COST_BASIS_ESTIMATE;
          annuityFundingGain += take * (1 - basisPct);
        }
      }
      state.funded = premiumNominal > 0 ? paid / premiumNominal : 1;
      state.basisRemaining = state.qualified ? 0 : paid;
      state.paidPremium = paid;
      annuityPremiumThisYear += paid;
      annuityEventsThisYear.push({ name: `Bought ${st.name || 'annuity'}`, amount: -paid, type: 'annuity_purchase',
        note: state.funded < 0.999 ? `only ${Math.round(state.funded * 100)}% funded` : undefined });
    });
    let annuityIncome = 0, annuityExcluded = 0;

    let totalSocialSecurity = 0, totalPension = 0, totalOtherIncome = 0, earnedIncome = 0;
    let nonSSIncome = 0; // Track non-SS income for calculating SS taxation
    let myEarnedIncome = 0, spouseEarnedIncome = 0; // Per-person for FICA wage base
    
    streams.forEach(stream => {
      // A 'joint' stream belongs to the household rather than to one person, so
      // it survives the first death and ends only at the second. Rental income,
      // an annuity with a joint-and-survivor election, a business interest,
      // royalties — anything that does not stop because one owner died.
      //
      // Without this option every stream was owned by exactly one spouse and
      // vanished at their death, while the projection carried on spending as if
      // it were still arriving. That silently overstated the survivor's
      // shortfall, and the only workaround was to mis-assign the income to
      // whichever spouse was modelled to live longer.
      //
      // Age window follows the PRIMARY, because that is whose ages the rest of
      // the plan is entered against — "starts at 65" means the primary's 65.
      const isJoint = stream.owner === 'joint';
      const ownerAge = (stream.owner === 'me' || isJoint) ? myAge : spouseAge;
      const ownerAlive = isJoint ? (primaryAlive || spouseAlive)
                       : stream.owner === 'me' ? primaryAlive : spouseAlive;
      // A joint stream COMMENCES on the primary's clock but ENDS on whoever is
      // still receiving it — the same rule the survivor pension below uses, and
      // for the same reason. Ending it on the primary's age would stop household
      // income at the age the FIRST-to-die would have reached, which is exactly
      // the failure this ownership option exists to remove: a rental ending at 95
      // stopped when a survivor three years younger was only 92.
      const recipientAge = isJoint && !primaryAlive ? spouseAge : ownerAge;
      
      // Skip income from deceased owner (survivor modeling)
      // Exception: pensions with survivorBenefit flag continue for the survivor
      if (survivorEnabled && !ownerAlive) {
        if ((stream.type === 'pension' || stream.type === 'annuity') && stream.survivorBenefit) {
          // Pension continues at the elected survivor rate. 50% is the common
          // default, but a joint-and-survivor election of 100% is a real option
          // in many systems — Alabama's RSA among them — and is expressed here
          // as survivorBenefitRate: 1.
          const survivorRate = stream.survivorBenefitRate || 0.5;
          // The term is measured against the SURVIVOR, because they are now the
          // recipient. It used to be measured against the deceased's notional
          // age, which cut the pension off early whenever the survivor was the
          // younger of the two: a pension ending at 95 stopped when the DECEASED
          // would have turned 95, leaving a spouse three years younger without
          // it for their last three years. Commencement still follows the
          // pension's own timeline, so an election that had not started at the
          // date of death still begins when it was due to.
          const survivorAge = primaryAlive ? myAge : spouseAge;
          const commenced = ownerAge >= stream.startAge;
          if (commenced && survivorAge <= stream.endAge) {
            // COLA keeps accruing on the pension's own clock — the benefit has
            // been indexing since it started, and the death does not reset that.
            const colaYears = streamColaYears(stream, ownerAge, yearsFromNow);
            const scale = stream.type === 'annuity' ? (annuityState[stream.id] ? annuityState[stream.id].funded : 1) : 1;
            const adjustedAmount = stream.amount * Math.pow(1 + (stream.cola || 0), colaYears) * survivorRate * scale;
            if (stream.type === 'annuity') {
              const ex = annuityExcludedPortion(stream, annuityState[stream.id], adjustedAmount);
              annuityIncome += adjustedAmount; annuityExcluded += ex;
              totalPension += adjustedAmount;
              nonSSIncome += adjustedAmount - ex;
            } else {
              totalPension += adjustedAmount;
              nonSSIncome += adjustedAmount;
            }
          }
        }
        // Social Security for deceased is handled separately via survivor benefit below
        return; // Skip all other income from deceased
      }
      
      const partial = streamPartialYear(stream, ownerAge, pi);
      if (ownerAge >= stream.startAge && recipientAge <= partial.endAge) {
        const colaYears = streamColaYears(stream, ownerAge, yearsFromNow);
        const adjustedAmount = stream.amount * Math.pow(1 + (stream.cola || 0), colaYears)
                             * partial.fraction;

        if (stream.type === 'earned_income') {
          earnedIncome += adjustedAmount;
          nonSSIncome += adjustedAmount;
          // Per-person, because the FICA wage base and the Social Security
          // earnings test are both per-person. A joint earned-income stream is
          // split between whoever is still alive — assigning it wholly to one
          // would push a single wage base over its cap and understate FICA.
          if (isJoint) {
            const living = (primaryAlive ? 1 : 0) + (spouseAlive ? 1 : 0);
            if (living === 2) { myEarnedIncome += adjustedAmount / 2; spouseEarnedIncome += adjustedAmount / 2; }
            else if (primaryAlive) myEarnedIncome += adjustedAmount;
            else spouseEarnedIncome += adjustedAmount;
          } else if (stream.owner === 'me') myEarnedIncome += adjustedAmount;
          else spouseEarnedIncome += adjustedAmount;
        } else if (stream.type === 'social_security') {
          // If survivor modeling is active and the other spouse has died,
          // the survivor gets the HIGHER of their own benefit or the deceased's.
          // We handle this by: keeping the living person's SS as-is here,
          // then adding a survivor SS adjustment below.
          totalSocialSecurity += adjustedAmount;
          // SS taxation calculated separately below
        } else if (stream.type === 'pension') {
          totalPension += adjustedAmount;
          nonSSIncome += adjustedAmount;
        } else if (stream.type === 'annuity') {
          // Payout scaled to what was actually funded. Qualified (pre-tax
          // money) is ordinary income like a pension, and rides the same
          // state retirement-income exclusions. Non-qualified excludes the
          // return of after-tax premium (Pub 939 exclusion ratio) until the
          // basis is recovered, then is fully taxable.
          const state = annuityState[stream.id];
          const scaled = adjustedAmount * (state ? state.funded : 1);
          const ex = annuityExcludedPortion(stream, state, scaled);
          annuityIncome += scaled; annuityExcluded += ex;
          totalPension += scaled;
          nonSSIncome += scaled - ex;
        } else {
          totalOtherIncome += adjustedAmount;
          nonSSIncome += adjustedAmount;
        }
      }
    });
    
    // ── SURVIVOR SS BENEFIT ADJUSTMENT ──────────────────────────────────────────
    // SSA rule: when one spouse dies, the survivor receives the HIGHER of:
    //   (a) their own benefit, or
    //   (b) what the deceased was getting (the survivor benefit).
    // The survivor cannot collect both. We model this by adding the difference
    // (uplift) when the deceased's benefit was higher.
    if (survivorEnabled && yearOfFirstDeath && (primaryAlive !== spouseAlive) && deceasedSSBenefit > 0) {
      const survivorOwner = primaryAlive ? 'me' : 'spouse';
      const survivorAge = primaryAlive ? myAge : spouseAge;
      // Both lookups require an explicitly individual owner. Without the second
      // test a stray 'joint' Social Security row — which the UI no longer offers
      // but an old plan or a hand-edited import could still carry — would match
      // `!== survivorOwner` and be treated as the deceased's benefit.
      const survivorStream = streams.find(s => s.type === 'social_security' && s.owner === survivorOwner);
      const deceasedStream = streams.find(s => s.type === 'social_security'
        && s.owner !== survivorOwner && (s.owner === 'me' || s.owner === 'spouse'));
      
      // Years of COLA that have accumulated on the deceased's benefit.
      // If they claimed before death, COLA from claim age onwards.
      // If they hadn't claimed yet at death, COLA only after the survivor claims.
      const deceasedCOLA = (deceasedStream && deceasedStream.cola) || 0;
      
      if (survivorStream && survivorAge >= survivorStream.startAge && survivorAge <= survivorStream.endAge) {
        // Case 1: Survivor is currently collecting their own SS.
        // totalSocialSecurity already includes the survivor's own COLA-adjusted benefit.
        // Add the uplift if the deceased's benefit (with COLA) exceeds it.
        const ownColaYears = streamColaYears(survivorStream, survivorAge, yearsFromNow);
        const currentOwnSS = survivorStream.amount * Math.pow(1 + (survivorStream.cola || 0), ownColaYears);
        // Approximation: apply same number of COLA years to the deceased's benefit.
        // (More precise would track each spouse's actual claim date and COLA history.)
        const deceasedColaYears = (deceasedStream && deceasedStream.todaysDollars) ? yearsFromNow : ownColaYears;
        const inheritedSS = deceasedSSBenefit * Math.pow(1 + deceasedCOLA, deceasedColaYears);
        if (inheritedSS > currentOwnSS) {
          totalSocialSecurity += (inheritedSS - currentOwnSS);
        }
      } else if (deceasedStream) {
        // Case 2: Survivor hasn't started their own SS yet.
        // Survivor benefits can be claimed as early as age 60 (50 if disabled).
        // We assume they claim at the deceased's start age or 60, whichever is later.
        const survivorClaimAge = Math.max(60, deceasedStream.startAge);
        if (survivorAge >= survivorClaimAge) {
          // Years of COLA since the deceased's stream would have started
          const yearsFromDeceasedStart = deceasedStream.todaysDollars
            ? yearsFromNow
            : Math.max(0, survivorAge - deceasedStream.startAge);
          const inheritedSS = deceasedSSBenefit * Math.pow(1 + deceasedCOLA, yearsFromDeceasedStart);
          totalSocialSecurity += inheritedSS;
          // Note: nonSSIncome doesn't change — SS is handled separately for tax purposes
        }
      }
    }
    
    // ── SOCIAL SECURITY EARNINGS TEST ─────────────────────────────────────────
    // If claiming SS before FRA while still earning, benefits are reduced.
    // $1 withheld per $2 earned above limit (or $1 per $3 in FRA year).
    // After FRA, benefits are recalculated upward to credit withheld months,
    // but the cash flow impact during working years matters for planning.
    let ssEarningsTestReduction = 0;
    if (totalSocialSecurity > 0 && earnedIncome > 0) {
      // Check each SS stream's owner against their FRA
      streams.forEach(stream => {
        if (stream.type !== 'social_security') return;
        const ownerAge = stream.owner === 'me' ? myAge : spouseAge;
        const ownerBirthYear = stream.owner === 'me'
          ? (pi.myBirthYear || (currentYear - pi.myAge))
          : (pi.spouseBirthYear || (currentYear - pi.spouseAge));
        const ownerFRA = getFullRetirementAge(ownerBirthYear);
        const ownerEarned = stream.owner === 'me' ? myEarnedIncome : spouseEarnedIncome;
        
        if (ownerAge >= stream.startAge && ownerAge < ownerFRA && ownerEarned > 0) {
          const reduction = calculateSSEarningsTestReduction(ownerEarned, ownerAge, ownerFRA, taxIndexYears, pi.inflationRate);
          // Can't reduce more than the SS benefit itself
          const colaYears = streamColaYears(stream, ownerAge, yearsFromNow);
          const thisBenefit = stream.amount * Math.pow(1 + (stream.cola || 0), colaYears);
          const cappedReduction = Math.min(reduction, thisBenefit);
          ssEarningsTestReduction += cappedReduction;
        }
      });
      
      // Apply reduction to total SS
      totalSocialSecurity = Math.max(0, totalSocialSecurity - ssEarningsTestReduction);
    }

    // The trust-fund shortfall, when the plan assumes one: everything paid
    // from Social Security this year — own, spousal and survivor benefits —
    // is cut to the payable share (see ssPayableShare).
    const ssShare = ssPayableShare(pi, year);
    const ssShortfallReduction = ssShare < 1 ? totalSocialSecurity * (1 - ssShare) : 0;
    totalSocialSecurity -= ssShortfallReduction;
    
    // ── ONE-TIME EVENTS ─────────────────────────────────────────────────────────
    // Process one-time income/expense events for this year
    let oneTimeExpenseTotal = 0;
    let oneTimeTaxableIncome = 0;
    let oneTimeNontaxableIncome = 0;
    let yearEvents = []; // Track which events fire this year
    
    events.forEach(evt => {
      const evtOwnerAge = evt.owner === 'spouse' ? spouseAge : myAge;
      if (evtOwnerAge === evt.age) {
        const adjustedAmount = evt.inflationAdjusted
          ? evt.amount * inflationFactor
          : evt.amount;
        
        if (evt.type === 'expense') {
          oneTimeExpenseTotal += adjustedAmount;
        } else if (evt.type === 'taxable_income') {
          oneTimeTaxableIncome += adjustedAmount;
          nonSSIncome += adjustedAmount;
        } else if (evt.type === 'nontaxable_income') {
          oneTimeNontaxableIncome += adjustedAmount;
        }
        yearEvents.push({ name: evt.name, amount: adjustedAmount, type: evt.type });
      }
    });

    // ── ASSET SALES ─────────────────────────────────────────────────────────────
    // An asset with a saleAge is disposed of in that year: the mortgage is paid
    // off out of the proceeds, the net cash becomes spendable, and any gain above
    // the §121 exclusion is a long-term capital gain.
    //
    // The cash and the tax are deliberately routed separately. Net proceeds join
    // oneTimeNontaxableIncome, which reduces this year's withdrawal need and
    // sweeps any remainder into a brokerage account. The taxable gain is added to
    // the capital-gains bucket further down. Splitting them is what keeps return
    // of basis and excluded gain untaxed while still spendable -- the whole point
    // of §121. Sending the gross through either channel alone would either tax
    // money that is not income or hide income that is.
    let assetSaleTaxableGain = annuityFundingGain; // brokerage sold to fund an annuity this year
    annuityEventsThisYear.forEach(ev => yearEvents.push(ev));
    let assetSaleProceeds = 0;
    let assetSaleExcludedGain = 0;
    assetList.forEach(asset => {
      if (!asset.saleAge) return;
      const ownerAge = asset.owner === 'spouse' ? spouseAge : myAge;
      if (ownerAge !== asset.saleAge) return;

      // The asset appreciates to the sale year; basis and costs do not. Cost
      // basis is a historical purchase price, and a percentage selling cost
      // scales with the sale price by construction.
      const salePrice = (asset.value || 0) * Math.pow(1 + (asset.appreciationRate || 0), yearsFromNow);
      const sellingCosts = salePrice * (asset.sellingCostPercent ?? 0.06);
      const mortgageOwed = remainingMortgageAt(asset, myAge, yearsFromNow, pi);
      const sale = computeAssetSale({
        salePrice,
        costBasis: asset.costBasis || 0,
        sellingCosts,
        mortgage: mortgageOwed,
        isPrimaryResidence: !!asset.isPrimaryResidence,
        filingStatus: effectiveFilingStatus,
      });
      assetSaleTaxableGain += sale.taxableGain;
      assetSaleExcludedGain += sale.excludedGain;
      assetSaleProceeds += Math.max(0, sale.netProceeds);
      oneTimeNontaxableIncome += Math.max(0, sale.netProceeds);
      yearEvents.push({ name: `Sold ${asset.name}`, amount: Math.max(0, sale.netProceeds), type: 'asset_sale' });
    });

    // Calculate FICA (employee share) on earned income — per-person for correct wage base application
    const myFICA = calculateFICA(myEarnedIncome, effectiveFilingStatus, taxIndexYears, pi.inflationRate);
    const spouseFICA = calculateFICA(spouseEarnedIncome, effectiveFilingStatus, taxIndexYears, pi.inflationRate);
    const totalFICA = myFICA.total + spouseFICA.total;
    
    // NOTE: taxable SS is computed below, AFTER the accounts loop, because the
    // pre-tax contribution deduction (which reduces AGI, and therefore the IRS
    // Pub 915 combined-income base) isn't known until contributions are tallied.

    // Determine if we're in retirement based on age (not earned income).
    // Hoisted above the contributions loop: a dated expense before retirement is
    // paid by pausing that year's saving, which means the loop below has to know.
    const isRetired = myAge >= pi.myRetirementAge;

    // ── RECURRING EXPENSES (categorized, with per-item inflation) ───────────────
    // spendFactor applies the survivor step-down to these household line items,
    // matching the haircut already applied to desiredIncome above. Computed here,
    // above the contributions loop, because the pre-retirement funding rule below
    // needs the total before contributions are committed.
    const recurringResult = calculateRecurringExpenses(recurringExpensesList, myAge, spouseAge, yearsFromNow, pi.inflationRate, spendFactor);
    const totalRecurringExpenses = recurringResult.total;

    // ── PRE-RETIREMENT DATED EXPENSES ──────────────────────────────────────────
    // Before retirement the engine assumes salary covers ordinary living — there
    // is no current-spending input to net against. But an expense the user
    // explicitly DATED (tuition at 55, a wedding at 58) is on top of ordinary
    // living and has to come from somewhere, and previously it came from nowhere:
    // the projection reported the figure and the portfolio was untouched, so a
    // $200k pre-retirement expense cost the plan exactly zero.
    //
    // Funding order is what households actually do: pause saving first, then draw.
    // Healthcare is deliberately excluded — pre-65 coverage while working is
    // employer/salary-funded, so treating it as unfunded is correct there.
    const preRetirementExpenseNeed = isRetired ? 0 : (totalRecurringExpenses + oneTimeExpenseTotal);

    // First pass: add contributions and calculate RMDs (before growth)
    let totalRMD = 0;
    const accountRMDs = {}; // Track RMD per account
    let preTaxContributions = 0; // Track pre-tax (401k/403b/457b/IRA) contributions for tax deduction
    const accountContributions = {}; // Track contribution per account for display
    const deductibleShareOf = {};    // id -> fraction of the contribution that was deductible
    
    accts.forEach(account => {
      accountContributions[account.id] = 0; // Initialize
      const ownerAge = account.owner === 'me' ? myAge : account.owner === 'spouse' ? spouseAge : Math.max(myAge, spouseAge);
      const yearsContributing = ownerAge - account.startAge;
      const contributionGrowth = account.contributionGrowth || 0;
      const ownerAlive = account.owner === 'me' ? primaryAlive : account.owner === 'spouse' ? spouseAlive : (primaryAlive || spouseAlive);
      
      // Add contributions if in contribution period AND owner is alive
      if (ownerAlive && ownerAge >= account.startAge && ownerAge < account.stopAge) {
        // Determine base contribution: fixed-$ from the field, or % of this year's salary.
        // In 'percent' mode the saver thinks "X% of paycheck" — the contribution scales
        // with the owner's salary COLA automatically, so contributionGrowth defaults to 0.
        let baseContribution = account.contribution;
        let isPercentMode = false;
        if (account.contributionMode === 'percent') {
          isPercentMode = true;
          const ownerSalary = account.owner === 'me' ? myEarnedIncome
                            : account.owner === 'spouse' ? spouseEarnedIncome
                            : 0;
          baseContribution = ownerSalary * ((account.employeePercent || 0) + (account.employerMatchPercent || 0));
        }
        // contributionGrowth is IGNORED in percent mode, and that is not a
        // shortcut. The contribution is already a fixed share of a salary that
        // grows with its own COLA, so applying growth on top compounds twice: an
        // 11%-of-pay deferral with 3% growth reaches 25.9% of pay by age 64 —
        // more than double what the saver entered, with nothing on screen saying
        // so. The field belongs to fixed-dollar mode, where it is the only way to
        // keep a contribution constant in real terms; switching such an account
        // to percent mode used to carry its growth rate along silently.
        const adjustedContribution = isPercentMode
          ? baseContribution
          : baseContribution * Math.pow(1 + contributionGrowth, Math.max(0, yearsContributing));
        accountBalances[account.id] += adjustedContribution;
        accountContributions[account.id] = Math.round(adjustedContribution);
        // A Roth contribution is basis: it comes out first and is never taxed
        // or penalised again.
        if (isRothAccount(account.type) && rothLayers[account.id]) {
          rothLayers[account.id].basis += adjustedContribution;
          if (rothLayers[account.id].opened === null && adjustedContribution > 0) rothLayers[account.id].opened = year;
        }
        
        // Pre-tax contributions reduce AGI (above-the-line deduction).
        // 401k, 403b, 457b, Traditional IRA contributions are tax-deductible.
        // Roth contributions are NOT deductible (already taxed).
        // Employer contributions (match, profit sharing) are NOT deducted from YOUR income
        // — they're an added benefit that doesn't come from your paycheck.
        // Employee contributions are deductible whether made by the primary ('me') or the
        // spouse ('spouse'), so both are credited here.
        // The 'both' option lumps employee + employer together and can't be cleanly split,
        // so it is NOT deducted — separate such an account into an employee row ('me'/'spouse')
        // and an employer row for accurate tax modeling.
        // Only money that actually left the saver's paycheck reduces taxable income.
        // Fixed mode: the whole contribution is the saver's, unless it's an
        // employer/both row (those aren't deducted — see note above).
        // Percent mode: a single account can hold BOTH the employee deferral and the
        // employer match (employeePercent + employerMatchPercent). Only the employee's
        // own % was ever in wages, so only that slice is deductible — the employer
        // match was never income and must not reduce AGI.
        const contributorRole = account.contributor || 'me';
        if (isPreTaxAccount(account.type) && adjustedContribution > 0) {
          let deductible = 0;
          // eslint-disable-next-line no-unused-vars -- captured below for the clawback
          if (account.contributionMode === 'percent') {
            const eePct = account.employeePercent || 0;
            const erPct = account.employerMatchPercent || 0;
            if (eePct + erPct > 0) deductible = adjustedContribution * (eePct / (eePct + erPct));
          } else if (contributorRole === 'me' || contributorRole === 'spouse') {
            deductible = adjustedContribution;
          }
          preTaxContributions += deductible;
          // Remember the deductible share so pausing this contribution can
          // reverse the deduction proportionally — you cannot deduct money you
          // did not end up contributing.
          deductibleShareOf[account.id] = adjustedContribution > 0 ? deductible / adjustedContribution : 0;
        }
      }
      
      // ── REQUIRED DISTRIBUTIONS ────────────────────────────────────────────
      // An account does not stop existing when its owner does. This used to skip
      // the RMD whenever the owner was dead, on the same "not alive for income"
      // convention the salary and Social Security blocks use. That convention is
      // right for INCOME, which a dead person stops earning, and wrong for an
      // ACCOUNT, which passes to the beneficiary and keeps its obligations. The
      // balance stayed in the projection and was handed to the heirs; only the
      // requirement to distribute disappeared, so a plan whose last pre-tax
      // dollars sat in the first-to-die's account compounded them untouched and
      // untaxed for the rest of the survivor's life.
      //
      // A surviving spouse who is the beneficiary may treat the account as their
      // own, which is the usual choice and the one modelled here: the survivor
      // becomes the owner and distributions run on THEIR age and birth year,
      // starting when they reach their own required beginning age. Once nobody
      // is alive there is no distribution to take, and the estate passes with
      // the heir tax the legacy figures already apply.
      // (Not modelled: a non-spouse beneficiary's 10-year drain, which the app
      // prices as a rate on the inherited balance rather than as a schedule.)
      const householdSurvives = primaryAlive || spouseAlive;
      if (isPreTaxAccount(account.type) && householdSurvives) {
        // Whose age governs this year: the owner while living, otherwise the
        // surviving spouse who inherited it.
        const rmdOwner = ownerAlive ? account.owner
          : (primaryAlive ? 'me' : 'spouse');
        const rmdAge = rmdOwner === 'spouse' ? spouseAge
          : rmdOwner === 'me' ? myAge : Math.max(myAge, spouseAge);
        const rmdBirthYear = rmdOwner === 'spouse' ? pi.spouseBirthYear : pi.myBirthYear;

        // Table II needs the OTHER spouse's age, and only applies while they are
        // alive to be the beneficiary. Once they have died the account owner is
        // back on Uniform Lifetime — which is always the case for an inherited
        // account, since the spouse who would have been the beneficiary is the
        // one who died.
        const beneficiaryAge = pi.filingStatus !== 'married_joint' ? undefined
          : !ownerAlive ? undefined
          : account.owner === 'spouse' ? (primaryAlive ? myAge : undefined)
          : (spouseAlive ? spouseAge : undefined);
        const rmd = calculateRMD(priorYearEndBalances[account.id] || 0, rmdAge, rmdBirthYear, beneficiaryAge);
        accountRMDs[account.id] = rmd;
        totalRMD += rmd;
      }
    });
    
    // ── FUND PRE-RETIREMENT DATED EXPENSES: PAUSE SAVING FIRST ─────────────────
    // Reduce this year's contributions to cover a dated pre-retirement expense
    // before touching the portfolio, proportionally across every account that was
    // contributing. Reversing a contribution also reverses its deduction, which
    // raises taxable income — that is real, and it is why this cannot simply be
    // netted off the balance.
    let contributionsPaused = 0;
    let preRetirementDrawNeed = 0;
    if (preRetirementExpenseNeed > 0) {
      const contributingIds = accts.map(a => a.id).filter(id => (accountContributions[id] || 0) > 0);
      const totalContributed = contributingIds.reduce((sum, id) => sum + accountContributions[id], 0);
      const toPause = Math.min(preRetirementExpenseNeed, totalContributed);
      if (toPause > 0 && totalContributed > 0) {
        contributingIds.forEach(id => {
          const share = accountContributions[id] / totalContributed;
          const cut = toPause * share;
          accountBalances[id] = Math.max(0, accountBalances[id] - cut);
          accountContributions[id] = Math.round(accountContributions[id] - cut);
          preTaxContributions -= cut * (deductibleShareOf[id] || 0);
          contributionsPaused += cut;
        });
      }
      preTaxContributions = Math.max(0, preTaxContributions);
      // Whatever pausing could not cover has to be withdrawn.
      preRetirementDrawNeed = Math.max(0, preRetirementExpenseNeed - contributionsPaused);
    }

    // ── PRE-TAX CONTRIBUTION DEDUCTION ──────────────────────────────────────────
    // Pre-tax 401k/403b/457b/IRA contributions are above-the-line deductions that
    // reduce AGI and therefore federal/state taxable income.
    // We cap the deduction at earned income (can't deduct more than you earn).
    const preTaxDeduction = Math.min(preTaxContributions, earnedIncome);

    // AGI-side non-SS income. IRS Pub 915 "combined income" starts from AGI, and
    // pre-tax deferrals are excluded from AGI — they are NOT added back for SS
    // taxation. (A prior comment here claimed the opposite, which overstated
    // taxable SS for anyone collecting SS while still contributing pre-tax.)
    const nonSSIncomeAfterDeduction = nonSSIncome - preTaxDeduction;

    // Taxable portion of Social Security benefits, on the deduction-adjusted base.
    const taxableSS = calculateSocialSecurityTaxableAmount(
      totalSocialSecurity,
      nonSSIncomeAfterDeduction,
      effectiveFilingStatus
    );

    // Taxable income after the pre-tax deduction, including taxable SS.
    const totalTaxableIncome_adjusted = nonSSIncomeAfterDeduction + taxableSS;
    
    // ── HALF-YEAR CONVENTION: PRE-WITHDRAWAL GROWTH ────────────────────────────
    // In reality, withdrawals happen throughout the year (mid-year on average),
    // not at year-end. Apply half the annual growth BEFORE withdrawals and the
    // other half AFTER. The product (1+cagr)^0.5 * (1+cagr)^0.5 = (1+cagr) keeps
    // total annual growth unchanged, but properly credits interim growth to
    // funds that were withdrawn mid-year (rather than crediting nothing).
    // Note: RMDs were already computed on post-contribution balances above
    // (consistent with prior behavior — IRS technically uses prior year-end).
    // Per-year market-return override (Monte Carlo / historical sequence).
    // An override may carry accountReturns — one return per account id, from
    // the per-account return model — in which case each account grows at its
    // own; an account without an entry, or an override without the map, grows
    // at the single marketReturn (the original one-shock-for-everything form,
    // which the stress test and the sequence-risk replay still use).
    const yrOverride = (yearOverrides && yearOverrides[yearsFromNow]) || null;
    const overrideRateFor = (account) => {
      if (!yrOverride) return account.cagr || 0;
      const per = yrOverride.accountReturns;
      const r = per && per[account.id];
      return (typeof r === 'number' && Number.isFinite(r)) ? r : yrOverride.marketReturn;
    };
    accts.forEach(account => {
      // Clamp at -1: a return below -100% is impossible for a long-only position
      // and would make Math.pow(1+r, 0.5) NaN, which then silently counts as a
      // surviving portfolio in the Monte Carlo success tally.
      const growthRate = Math.max(-1, overrideRateFor(account));
      const halfGrowth = Math.pow(1 + growthRate, 0.5);
      accountBalances[account.id] = Math.max(0, accountBalances[account.id]) * halfGrowth;
    });
    const poolGrowthRate = Math.max(-1, yrOverride ? yrOverride.marketReturn : reinvestmentGrowthRate);
    excessReinvestmentPool *= Math.pow(1 + poolGrowthRate, 0.5);

    // Calculate totals AFTER pre-withdrawal half-growth (used by withdrawal solver below)
    let totalPreTaxBalance = 0, totalRothBalance = 0, totalBrokerageBalance = 0;
    accts.forEach(account => {
      if (isPreTaxAccount(account.type)) {
        totalPreTaxBalance += accountBalances[account.id];
      } else if (isRothAccount(account.type)) {
        totalRothBalance += accountBalances[account.id];
      } else {
        totalBrokerageBalance += accountBalances[account.id];
      }
    });
    
    // ── TAXABLE-ACCOUNT DIVIDENDS ──────────────────────────────────────────────
    // A taxable brokerage account distributes dividends and interest every year,
    // and they are taxed in that year whether or not you sell anything. The
    // engine previously ignored this: account CAGRs are TOTAL returns (dividends
    // included), so the whole yield compounded untaxed, as if a taxable account
    // were an IRA. That understated lifetime tax and biased withdrawal-order
    // comparisons toward draining tax-sheltered accounts first.
    //
    // Modeled as qualified dividends — preferential 0/15/20% rates, like realized
    // gains — which fits a typical broad index portfolio. A holder of bond funds,
    // REITs or high-turnover funds would owe ORDINARY rates on much of it and is
    // better off raising the yield to compensate. Balances are not reduced: the
    // dividend is already inside the CAGR (i.e. reinvested); what this adds is
    // the tax on it, which the withdrawal solver then funds.
    const dividendYield = pi.brokerageDividendYield ?? 0.02;
    const brokerageDividends = Math.max(0, totalBrokerageBalance * dividendYield);

    const totalGuaranteedIncome = totalSocialSecurity + totalPension + totalOtherIncome;
    // What the solver ASKS the portfolio for. The amount actually withdrawn is
    // computed in Steps 1-2 below and can be less when balances run out — see
    // `portfolioWithdrawal` / `unfundedShortfall`.
    let requestedWithdrawal = 0;
    let portfolioWithdrawal = 0;
    let federalTax = 0;
    let stateTax = 0;
    let actualWithdrawalNeeded = 0; // Track withdrawal needed for spending (excluding forced RMDs)
    // Initialize here so they're always in scope for the data push at end of loop,
    // regardless of whether we enter the isRetired block this year.
    let qcdAmount = 0;
    const charitablePercent = pi.charitableGivingPercent || 0;
    let finalTotalTaxableIncome = totalTaxableIncome_adjusted; // Updated inside isRetired block with actual withdrawal income
    let finalTaxableSS_out = taxableSS; // Updated inside isRetired block when withdrawals change SS taxation
    
    // isRetired is computed above the contributions loop (see there).
    
    // Adjust desired income for one-time events:
    // - Expenses increase what we need to withdraw
    // - Non-taxable income (inheritance, gift) directly reduces withdrawal need
    // - Taxable one-time income already added to nonSSIncome above
    
    // ── HEALTHCARE EXPENSES (unified model) ─────────────────────────────────────
    const healthcareResult = calculateHealthcareExpenses(pi, myAge, spouseAge, yearsFromNow, primaryAlive, spouseAlive);
    const healthcareExpense = healthcareResult.total;

    // Qualified medical expenses an HSA may reimburse tax-free this year.
    //
    // Two sources, because neither alone is right. The modelled healthcare cost
    // is real QME, but it is zero for a plan whose healthcare sits inside its
    // spending target — and telling those households their HSA is suddenly all
    // taxable would be both alarming and wrong. So pi.hsaQualifiedExpenses lets
    // a plan state its medical spending directly, in today's dollars, indexed at
    // the medical rate rather than general inflation.
    //
    // Dental, vision, hearing, and long-term care premiums are qualified and are
    // typically NOT in the modelled figure, which is another reason the manual
    // input exists.
    const medInflation = pi.medicalInflation ?? MEDICAL_INFLATION_RATE;
    const hsaQualifiedBudget = healthcareExpense
      + (pi.hsaQualifiedExpenses || 0) * Math.pow(1 + medInflation, yearsFromNow);

    // ── ACA MARKETPLACE PREMIUM (MAGI-driven, pre-65 retired persons) ───────────
    // When pi.pre65Coverage === 'aca', retired under-65 household members buy
    // marketplace coverage: net premium = benchmark − premium tax credit, and the
    // credit depends on MAGI — which depends on withdrawals. Mirrors the IRMAA
    // pattern: estimate here from pre-withdrawal income, correct per solver
    // iteration, and settle from final MAGI after withdrawals are known.
    // ACA MAGI = AGI + tax-exempt interest (not modeled) + UNTAXED Social Security.
    const acaPersons = healthcareResult.acaPersons || 0;
    const acaMedInflationFactor = Math.pow(1 + (pi.medicalInflation || MEDICAL_INFLATION_RATE), yearsFromNow);
    const acaGrossPremium = acaPersons > 0
      ? acaPersons * (pi.acaBenchmarkPremium || ACA_BENCHMARK_PREMIUM_2026) * acaMedInflationFactor
      : 0;
    // FPL household = the tax household (both spouses when MFJ and both alive),
    // even if one of them is already on Medicare.
    const acaHouseholdSize = (effectiveFilingStatus === 'married_joint' && primaryAlive && spouseAlive) ? 2 : 1;
    const acaCredit = (acaMagi) => calculateACAPremiumCredit({
      magi: acaMagi, householdSize: acaHouseholdSize,
      benchmarkPremium: acaGrossPremium, yearsFromNow: taxIndexYears, inflationRate: pi.inflationRate,
    });
    // AGI ≈ totalTaxableIncome_adjusted (net non-SS income + taxable SS).
    const baseACAMagi = totalTaxableIncome_adjusted + (totalSocialSecurity - taxableSS);
    const estACANetPremium = acaGrossPremium > 0 ? acaCredit(baseACAMagi).netPremium : 0;
    
    // recurringResult / totalRecurringExpenses are computed above (see there).
    
    // Adjusted desired income includes: base retirement spending + one-time expenses
    // + healthcare + recurring expense items + estimated ACA net premium (the
    // solver books MAGI-driven premium movement as a delta, like IRMAA)
    const adjustedDesiredIncome = desiredIncome + oneTimeExpenseTotal + healthcareExpense + totalRecurringExpenses + estACANetPremium;
    
    // Pre-tax floor, needed by BOTH the solver's composition estimate and the
    // execution loop below. They have to agree: if the estimate ignores the floor
    // it predicts a large taxable pre-tax draw, grosses the withdrawal up for tax
    // that execution never incurs (it takes tax-free Roth instead), and the plan
    // over-withdraws by the difference every year.
    const preTaxFloorToday = pi.rothConversionPreTaxFloor || 0;
    const preTaxFloorAdj = preTaxFloorToday > 0 ? preTaxFloorToday * inflationFactor : 0;

    // Retired: the portfolio funds the whole spending target. Not retired but with
    // a dated expense left unfunded after pausing contributions: the portfolio
    // funds that remainder, and nothing else. Both go through one solver so the
    // gross-up for tax, capital gains, NIIT and the early-withdrawal penalty is
    // identical in each case.
    if (isRetired || preRetirementDrawNeed > 0) {
      // Calculate taxes on guaranteed income + any earned income first
      const baseGrossIncome = totalTaxableIncome_adjusted; // Adjusted for pre-tax contributions
      const baseFederalTax = calculateFederalTax(baseGrossIncome, effectiveFilingStatus, taxIndexYears, pi.inflationRate, fedOpts(baseGrossIncome + preTaxDeduction));
      // For state tax, pension is retirement income exempt in some states (e.g., Alabama)
      const baseRetirementIncome = totalPension;
      const baseStateTax = calculateStateTax(baseGrossIncome, pi.state, effectiveFilingStatus, taxIndexYears, pi.inflationRate, taxableSS, baseRetirementIncome, { totalSS: totalSocialSecurity, federalTaxPaid: baseFederalTax, primaryAge: myAge, spouseAge: spouseAge });
      
      // Net income from guaranteed sources + earned income + non-taxable one-time income
      const netCurrentIncome = totalGuaranteedIncome + earnedIncome + oneTimeNontaxableIncome - baseFederalTax - baseStateTax - totalFICA;
      
      // Estimate IRMAA surcharge (Medicare premium increases for high earners)
      // This is an out-of-pocket cost that must be covered by withdrawals
      // Use base MAGI as starting estimate; actual IRMAA recalculated after final MAGI known
      let estimatedIRMAA = 0;
      const estMedicareEligible = age65Count; // same predicate as the 65+ deductions
      if (estMedicareEligible > 0) {
        // With lookback history the surcharge is exact (fixed by year t−2 MAGI);
        // only the first two projection years fall back to a current-year estimate.
        const baseMAGI = irmaaLookbackMAGI !== null ? irmaaLookbackMAGI : baseGrossIncome;
        estimatedIRMAA = calculateIRMAASurcharge(baseMAGI, effectiveFilingStatus, taxIndexYears, pi.inflationRate, estMedicareEligible).totalSurcharge;
      }
      
      // How much the portfolio must deliver AFTER tax this year.
      //  - retired: the whole spending target, less what guaranteed income covers
      //  - still working: only the dated expense that pausing contributions could
      //    not absorb. Salary is NOT netted here — it is already spoken for by
      //    ordinary living, which this engine does not model as a line item.
      let afterTaxGap = isRetired
        ? Math.max(0, adjustedDesiredIncome + estimatedIRMAA - netCurrentIncome)
        : preRetirementDrawNeed;
      
      // Calculate QCD parameters for this year (needed for tax estimation)
      // Note: charitablePercent is declared in outer scope for pre-retirement year access
      // A let: under a withdrawal-led strategy the gift is re-sized from the
      // spending the strategy's draw delivers (see the strategy block below).
      let charitableGiving = charitablePercent > 0 ? desiredIncome * (charitablePercent / 100) : 0;
      // The year's QCD limit, indexed from its published year — not grown from
      // today with the year's realized inflation, which in 2027+ put it a
      // year off and in a simulation moved it with the simulated prices.
      const qcdY = publishedFor('qcd', taxIndexYears, pi.inflationRate);
      const adjustedQCDLimit = qcdY.table * qcdY.factor;
      const householdQCDLimit = effectiveFilingStatus === 'married_joint' ? adjustedQCDLimit * 2 : adjustedQCDLimit;
      // opts.disableQCD runs the identical plan with the exclusion switched off,
      // so the QCD's worth can be measured as a difference rather than estimated
      // from a bracket. It is only ever set by qcdTaxSavings below.
      const canDoQCD = charitablePercent > 0 && myAge >= QCD_START_AGE && !opts.disableQCD;

      // ── BRACKET-FILL WITHDRAWAL ORDER ─────────────────────────────────────────
      // pi.withdrawalBracketFill ('12%', '22%', …) says: whatever the priority
      // order, spend pre-tax FIRST up to the top of that bracket, then follow the
      // order with pre-tax held back, and only go past the bracket top if the
      // other accounts cannot cover the year. It is the classic bracket-
      // management order — cheap ordinary income every year, Roth only above it
      // — and it composes with a conversion fill to a higher bracket, which
      // prices its room from the pre-tax already withdrawn and simply fills the
      // rest. The room is sized once here, before the solver, so the solver
      // and the executor draw against the same figure.
      const fillBracket = isRetired && (afterTaxGap > 0 || strategyDraw !== null) ? String(pi.withdrawalBracketFill || '') : '';
      const sizeBracketFillRoom = () => fillBracket ? ordinaryBracketRoom(fillBracket, {
        filingStatus: effectiveFilingStatus, taxIndexYears, inflationRate: pi.inflationRate, inflationFactor,
        // QCD dollars are excluded from income; the RMD-funded share is the only
        // part known before the draw is sized, so that is the part credited.
        ordinaryBase: nonSSIncomeAfterDeduction + totalRMD
          - (canDoQCD ? Math.min(charitableGiving, totalRMD, householdQCDLimit) : 0),
        capitalGains: brokerageDividends + assetSaleTaxableGain,
        totalSocialSecurity, preTaxDeduction, fedOpts,
      }) : 0;
      let bracketFillRoom = sizeBracketFillRoom();
      yearBracketFill = { bracket: fillBracket, room: bracketFillRoom };

      // ── WITHDRAWAL-COMPOSITION ESTIMATOR ────────────────────────────────────────
      // Used by the solver so the tax gross-up reflects the ACTUAL draw (Roth = tax-free,
      // brokerage = mostly basis), not a fixed guess. Mirrors the real Step-2 sequencing.
      const solverPriority = pi.withdrawalPriority || ['pretax', 'brokerage', 'roth'];
      const solverAccountTypes = (category) => {
        switch (category) {
          case 'pretax': return PRE_TAX_TYPES;
          case 'roth': return ROTH_TYPES;
          case 'brokerage': return [...BROKERAGE_TYPES, ...HSA_TYPES];
          default: return [];
        }
      };
      // Simulate spending `gross` across the priority order on a COPY of current balances.
      // RMDs are removed from pre-tax balances first (they're withdrawn before voluntary draws).
      // Returns { preTax: ordinary pre-tax voluntarily drawn, gains: realized LT capital gains }.
      const estimateDrawComposition = (gross) => {
        let need = Math.max(0, gross - totalRMD); // voluntary draw beyond the mandatory RMD
        let preTax = 0, gains = 0, penalized = 0, hsaNonQual = 0;
        const simRoth = {};
        Object.keys(rothLayers).forEach(id => {
          simRoth[id] = { basis: rothLayers[id].basis, opened: rothLayers[id].opened,
                          tranches: rothLayers[id].tranches.map(t => ({ ...t })) };
        });
        const bal = {};
        accts.forEach(a => {
          bal[a.id] = accountBalances[a.id];
          if (isPreTaxAccount(a.type)) bal[a.id] = Math.max(0, bal[a.id] - (accountRMDs[a.id] || 0));
        });
        // Mirror of the execution loop's floor logic — see the comment there. The
        // two must stay in step or the gross-up is priced off the wrong accounts.
        const simPreTaxTotal = () => accts.reduce((sum, a) =>
          sum + (isPreTaxAccount(a.type) ? Math.max(0, bal[a.id] || 0) : 0), 0);
        const simAllowance = (respectFloor) =>
          respectFloor && preTaxFloorAdj > 0 ? Math.max(0, simPreTaxTotal() - preTaxFloorAdj) : Infinity;
        // Mirror of the executor's HSA limit. Teaching the executor about a cap
        // and not the solver is a mistake this codebase has already made once
        // with the pre-tax floor: the solver priced the gross-up off accounts the
        // executor then refused to touch, and over-withdrew every year as a
        // result. Non-qualified HSA money is ordinary income AND penalised, so a
        // solver that thinks it is tax-free understates the gross-up twice over.
        let simHsaQualified = hsaQualifiedBudget;
        const simHsaAllowance = (respectFloor) =>
          respectFloor ? Math.max(0, simHsaQualified) : Infinity;
        const simAnyHsa = accts.some(a => isHSAAccount(a.type) && (bal[a.id] || 0) > 0);
        let pool = excessReinvestmentPool;
        // Mirror of the executor's bracket fill: pre-tax first up to the room,
        // held there for the rest of pass 1, unlimited only in pass 2.
        let simFillRoom = bracketFillRoom;
        const simFillCap = (respectFloor) => (fillBracket && respectFloor) ? Math.max(0, simFillRoom) : Infinity;
        for (const respectFloor of [true, false]) {
        if (need <= 0) break;
        if (!respectFloor && preTaxFloorAdj <= 0 && !simAnyHsa && !fillBracket) break;
        const passOrder = (fillBracket && respectFloor)
          ? ['pretax', ...solverPriority.filter(c => c !== 'pretax')] : solverPriority;
        for (const category of passOrder) {
          if (need <= 0) break;
          const types = solverAccountTypes(category);
          accts.forEach(a => {
            if (types.includes(a.type) && need > 0) {
              const cap = isPreTaxAccount(a.type) ? Math.min(simAllowance(respectFloor), simFillCap(respectFloor))
                        : isHSAAccount(a.type) ? simHsaAllowance(respectFloor)
                        : Infinity;
              const w = Math.min(bal[a.id], need, cap);
              if (w <= 0) return;
              bal[a.id] -= w; need -= w;
              if (isPreTaxAccount(a.type)) {
                preTax += w;
                simFillRoom -= w;
                // §72(t): the solver must gross up for the penalty, or an early
                // retiree's spending target is silently missed by 10% of the draw.
                penalized += w * penaltyShareFor(a);
              }
              else if (isHSAAccount(a.type)) {
                const qualified = Math.min(w, Math.max(0, simHsaQualified));
                simHsaQualified -= qualified;
                const nonQualified = w - qualified;
                if (nonQualified > 0) {
                  preTax += nonQualified;
                  hsaNonQual += nonQualified;
                }
              }
              else if (isBrokerageAccount(a.type)) {
                const basisPct = (a.costBasisPercent !== undefined && a.costBasisPercent !== null) ? a.costBasisPercent : BROKERAGE_COST_BASIS_ESTIMATE;
                gains += w * (1 - basisPct);
              }
              else if (isRothAccount(a.type)) {
                // Not simply tax-free any more: a draw that reaches an unseasoned
                // conversion before 59½ owes the penalty, and one that reaches
                // earnings owes income tax too. Previewed against a per-pass copy
                // so the solver's iterations cannot drain the real layers.
                const lay = simRoth[a.id];
                if (lay) {
                  const rd = rothDrawFromLayers(lay, w, a.owner === 'spouse' ? spouseAge : myAge, year, true);
                  penalized += rd.penalized;
                  preTax += rd.taxable;
                }
              }
            }
          });
          if (category === 'brokerage' && need > 0 && pool > 0) {
            const pw = Math.min(pool, need); pool -= pw; need -= pw;
            gains += pw * 0.20; // reinvestment pool is basis-heavy (≈80% basis)
          }
        }
        } // end floor pass
        return { preTax, gains, penalized, hsaNonQual };
      };

      // What a gross draw of `testWithdrawal` delivers this year once its own taxes
      // are paid (and any IRMAA-tier or ACA-credit movement it causes). The
      // spending-led solver below searches for the draw whose net meets the gap;
      // a withdrawal-led strategy asks it once, for the draw it has chosen.
      //
      // `base`, when given, replaces the year's own income base — used once, to
      // price the strategy's draw as if a salary still being earned were not
      // there (see the strategy block below). The IRMAA and ACA corrections are
      // deltas against this year's real estimates, so they are left out then.
      const netFromDraw = (testWithdrawal, base = null) => {
          const nonSSBase = base ? base.nonSS : nonSSIncomeAfterDeduction;
          const deductionBase = base ? 0 : preTaxDeduction;
          // Estimate the ACTUAL draw composition for this test withdrawal by simulating the
          // withdrawal priority against current balances (see estimateDrawComposition above).
          // This replaces the old fixed guess (100% pre-tax if pre-tax-first, else 70%), which
          // grossed the withdrawal up for phantom tax on Roth-first / brokerage-first strategies.
          const draw = estimateDrawComposition(testWithdrawal);
          const totalPreTaxFromWithdrawals = totalRMD + draw.preTax; // ordinary income: RMD + voluntary pre-tax
          // Preferential-rate income: realized long-term gains PLUS the year's
          // qualified dividends, which are taxable whether or not anything sold.
          const estimatedGains = draw.gains + brokerageDividends;

          // Calculate QCD if applicable (reduces taxable ordinary income)
          let estimatedQCD = 0;
          if (canDoQCD) {
            estimatedQCD = Math.min(charitableGiving, totalPreTaxFromWithdrawals, householdQCDLimit);
          }

          // Taxable ordinary portion of withdrawals (pre-tax minus QCD)
          const taxableWithdrawals = Math.max(0, totalPreTaxFromWithdrawals - estimatedQCD);

          // SS taxable amount uses "combined income" which INCLUDES capital gains (IRS Pub 915).
          // Base is net of the pre-tax contribution deduction (AGI-side), matching the final calc.
          const adjustedNonSSIncome = nonSSBase + taxableWithdrawals + estimatedGains;
          const adjustedTaxableSS = calculateSocialSecurityTaxableAmount(
            totalSocialSecurity, adjustedNonSSIncome, effectiveFilingStatus
          );
          // Federal ORDINARY tax base EXCLUDES capital gains (taxed at preferential LTCG rates below).
          const ordinaryBaseGross = nonSSBase + taxableWithdrawals + adjustedTaxableSS;
          // MAGI drives both the NIIT threshold and the senior-deduction phaseout,
          // so it is derived before the federal tax that depends on the deduction.
          const iterMAGI = ordinaryBaseGross + estimatedGains + deductionBase;
          const totalFedOrdinary = calculateFederalTax(ordinaryBaseGross, effectiveFilingStatus, taxIndexYears, pi.inflationRate, fedOpts(iterMAGI));
          // LTCG tax on realized gains, stacked above ordinary taxable income.
          // The 65+ deductions lower ordinary taxable income, so gains stack lower too.
          const iterAdjDeduction = getFederalDeduction(effectiveFilingStatus, taxIndexYears, pi.inflationRate, fedOpts(iterMAGI));
          // A deduction larger than ordinary income is not lost: the Qualified
          // Dividends and Capital Gain Tax Worksheet (line 5) applies what is left
          // of it against the gains. The final calculation has always done this;
          // the solver clamped ordinary-minus-deduction at zero and then taxed
          // every dollar of gain on top, so in any low-ordinary-income year — a
          // brokerage-funded early retirement is the common one — it priced tax
          // on a slice of gain that was never taxable, grossed the withdrawal up
          // for it, and over-delivered. Measured: $4,486 in one first-retirement
          // year, exactly 15% of a $29,951 deduction. Same three lines as the
          // final calculation now, so the two cannot disagree on this again.
          const iterUnusedDeduction = Math.max(0, iterAdjDeduction - ordinaryBaseGross);
          const iterTaxableGains = Math.max(0, estimatedGains - iterUnusedDeduction);
          const estCapGainsTax = calculateCapitalGainsTax(
            iterTaxableGains, Math.max(0, ordinaryBaseGross - iterAdjDeduction) + iterTaxableGains,
            effectiveFilingStatus, taxIndexYears, pi.inflationRate
          );
          // NIIT (3.8%) — kicks in when MAGI crosses the filing-status threshold.
          // Mirrors the final-block calc at the bottom of the year loop so the solver
          // pre-funds the surtax instead of having it eat into realized net income.
          const iterInvestmentIncome = estimatedGains; // gains + dividends, already combined above
          const iterNIIT = calculateNIIT(iterInvestmentIncome, iterMAGI, effectiveFilingStatus);
          // §72(t) additional tax on the early-distribution slice of this draw,
          // plus §223(f)'s 20% on any HSA money drawn beyond qualified medical
          // expenses before 65. Both are additional taxes the gross-up must fund.
          const iterPenalty = draw.penalized * EARLY_WITHDRAWAL_PENALTY_RATE
            + (myAge < HSA_PENALTY_END_AGE ? (draw.hsaNonQual || 0) * HSA_NONQUALIFIED_PENALTY_RATE : 0);
          const totalFedTax = totalFedOrdinary + estCapGainsTax + iterNIIT + iterPenalty;
          // Retirement income for state exemption: pension only (401k/IRA withdrawals are NOT exempt).
          // State taxes capital gains as ordinary income → use the gains-inclusive base.
          const iterRetirementIncome = totalPension;
          // qualifiedRetirementWithdrawals must be passed here for the same reason
          // the final calculation passes it: IL/MS/PA exempt qualified plan
          // distributions outright, and NY/NJ run an exclusionFn that reads the
          // figure directly. Omitting it made the solver price state tax on money
          // the final calculation then exempted, so it grossed the withdrawal up
          // for a bill that never arrived and the year over-delivered — by $5,438
          // in Illinois and $2,397 in New York on the P85 fixture. Raw and
          // pre-QCD, mirroring the final call exactly.
          const totalStateTax = calculateStateTax(adjustedNonSSIncome + adjustedTaxableSS, pi.state, effectiveFilingStatus, taxIndexYears, pi.inflationRate, adjustedTaxableSS, iterRetirementIncome, { totalSS: totalSocialSecurity, federalTaxPaid: totalFedOrdinary, primaryAge: myAge, spouseAge: spouseAge, qualifiedRetirementWithdrawals: totalPreTaxFromWithdrawals });

          // Tax attributable to the withdrawal = total tax minus tax on guaranteed income alone.
          const withdrawalFedTax = totalFedTax - (base ? base.fedTax : baseFederalTax);
          const withdrawalStateTax = totalStateTax - (base ? base.stateTax : baseStateTax);
          const withdrawalTax = withdrawalFedTax + withdrawalStateTax;

          // IRMAA cliff correction — only relevant in the first two projection
          // years (no lookback history): there the surcharge tracks current MAGI,
          // so withdrawals can push it up. Under lookback the surcharge is fixed
          // by year t−2 income and this year's withdrawals cannot move it.
          const iterIRMAA = (estMedicareEligible > 0 && irmaaLookbackMAGI === null)
            ? calculateIRMAASurcharge(iterMAGI, effectiveFilingStatus, taxIndexYears, pi.inflationRate, estMedicareEligible).totalSurcharge
            : estimatedIRMAA;
          const iterIRMAADelta = base ? 0 : iterIRMAA - estimatedIRMAA;

          // ACA premium correction — withdrawals move MAGI, which moves the
          // premium tax credit. Book only the delta vs. the pre-loop estimate
          // (estACANetPremium is already inside adjustedDesiredIncome), exactly
          // like the IRMAA correction above. ACA MAGI adds UNTAXED SS to AGI.
          let iterACADelta = 0;
          if (acaGrossPremium > 0 && !base) {
            const iterACAMagi = ordinaryBaseGross + estimatedGains + (totalSocialSecurity - adjustedTaxableSS);
            iterACADelta = acaCredit(iterACAMagi).netPremium - estACANetPremium;
          }

          // Net income from this withdrawal (after taxes, IRMAA tier crossings,
          // and ACA subsidy movement)
        return testWithdrawal - withdrawalTax - iterIRMAADelta - iterACADelta;
      };

      // A withdrawal-led strategy has already chosen the draw. What it nets, with
      // the plan's other income, is the year's spending. The gap is then
      // re-stated so the solver below lands on the chosen draw plus whatever the
      // plan's modelled costs (healthcare, care, IRMAA, recurring and one-time
      // expenses) add on top of it — the same place they sit under a target.
      //
      // The charitable gift is a share of spending, so it has to follow the
      // strategy's spending rather than the target it replaced — the final
      // calculation sizes the gift (and so the QCD) from this figure. Sizing it
      // from the old target priced a different QCD here than the final
      // calculation applied, and every QCD year missed by $1,000–1,400. The two
      // depend on each other (the QCD moves the draw's tax, which moves its
      // net), so a few passes settle them; the gift is a small share and each
      // pass shrinks the change.
      //
      // A salary still being earned — a spouse still working, or the last
      // paychecks of the retirement year — pays toward that spending first, as
      // it does under a target. So the strategy's spending is what its draw and
      // the plan's other income deliver WITHOUT the salary, priced on a base
      // with the salary taken out; the salary then covers part of it and the
      // portfolio draws the rest. Adding the salary on top, as before, showed a
      // working spouse's pay as retirement spending and drew the strategy's
      // full amount in years the household did not need it.
      let salaryFree = null;
      if (strategyDraw !== null && isRetired && earnedIncome > 0) {
        const nonSS = Math.max(0, nonSSIncomeAfterDeduction - (earnedIncome - preTaxDeduction));
        const ssTaxable = calculateSocialSecurityTaxableAmount(totalSocialSecurity, nonSS, effectiveFilingStatus);
        const gross = nonSS + ssTaxable;
        const fedTax = calculateFederalTax(gross, effectiveFilingStatus, taxIndexYears, pi.inflationRate, fedOpts(gross));
        const stateTax = calculateStateTax(gross, pi.state, effectiveFilingStatus, taxIndexYears, pi.inflationRate, ssTaxable, totalPension, { totalSS: totalSocialSecurity, federalTaxPaid: fedTax, primaryAge: myAge, spouseAge: spouseAge });
        salaryFree = { nonSS, fedTax, stateTax, netIncome: totalGuaranteedIncome + oneTimeNontaxableIncome - fedTax - stateTax };
      }
      if (strategyDraw !== null && isRetired) {
        for (let pass = 0; pass < 4; pass++) {
          desiredIncome = Math.max(0, salaryFree
            ? netFromDraw(strategyDraw, salaryFree) + salaryFree.netIncome
            : netFromDraw(strategyDraw) + netCurrentIncome);
          const gift = charitablePercent > 0 ? desiredIncome * (charitablePercent / 100) : 0;
          if (Math.abs(gift - charitableGiving) < 1) break;
          charitableGiving = gift;
          bracketFillRoom = sizeBracketFillRoom();
          yearBracketFill = { bracket: fillBracket, room: bracketFillRoom };
        }
        afterTaxGap = Math.max(0, desiredIncome + oneTimeExpenseTotal + healthcareExpense
          + totalRecurringExpenses + estACANetPremium + estimatedIRMAA - netCurrentIncome);
      }

      // Iteratively calculate the right withdrawal to hit desired net income
      // This properly accts for actual marginal tax rates, QCD benefits,
      // and the circular dependency where withdrawals affect SS taxation
      let withdrawalNeeded = 0;
      // How many passes the solver used. It stops at $10 or after
      // MAX_ITERATIONS_FOR_TAX_CALC; the residual itself is measured on the
      // delivered figure just before the row is pushed (see deliveredNet), not
      // on the loop's estimate, because the two can disagree.
      solverIterations = 0;
      if (afterTaxGap > 0) {
        // Start with the gap — or, under a withdrawal-led strategy, at the draw it
        // chose, which the solver then only moves for a one-time expense.
        let testWithdrawal = (strategyDraw !== null && isRetired) ? strategyDraw : afterTaxGap;
        // The previous pass, for the secant step below.
        let prevWithdrawal = null, prevNet = null;
        
        for (let i = 0; i < MAX_ITERATIONS_FOR_TAX_CALC; i++) { // Iterate to converge
          const netFromWithdrawal = netFromDraw(testWithdrawal);
          
          // How far off are we?
          const shortfall = afterTaxGap - netFromWithdrawal;
          
          // Adjust withdrawal
          solverIterations = i + 1;
          if (Math.abs(shortfall) < 10) break; // Close enough
          // Secant step: scale the correction by how much net a withdrawal
          // dollar actually delivered on the last pass. The plain update
          // (withdrawal += shortfall) assumes every extra dollar drawn arrives in
          // full, so each pass closes only (1 − marginal rate) of the gap. At an
          // all-in marginal rate of ~62% — 37% federal, the 20% pre-65 HSA
          // penalty, state on top — that is 38% per pass, and the loop ran out
          // of passes $300 short. Measuring the slope converges in a few passes
          // at any rate. First pass, a flat or inverted slope (an IRMAA or ACA
          // cliff can make one more dollar deliver less), or an implausible one
          // all fall back to the plain step, which is what ran before.
          let slope = 1;
          if (prevWithdrawal !== null && Math.abs(testWithdrawal - prevWithdrawal) > 1) {
            const measured = (netFromWithdrawal - prevNet) / (testWithdrawal - prevWithdrawal);
            if (Number.isFinite(measured) && measured > 0.05 && measured <= 1.5) slope = measured;
          }
          prevWithdrawal = testWithdrawal;
          prevNet = netFromWithdrawal;
          testWithdrawal += shortfall / slope;
          testWithdrawal = Math.max(0, testWithdrawal); // Don't go negative
        }
        
        withdrawalNeeded = testWithdrawal;
        requestedWithdrawal = Math.max(totalRMD, withdrawalNeeded);
      } else {
        withdrawalNeeded = 0;
        requestedWithdrawal = totalRMD;
      }

      // Store actual withdrawal needed for excess RMD calculation
      actualWithdrawalNeeded = withdrawalNeeded;
    } else {
      // Still pre-retirement AND no dated expense needing a draw — take any RMD
      // that applies and nothing more. (Someone still working past 73/75 can owe
      // an RMD; the branch above handles the dated-expense case.)
      requestedWithdrawal = totalRMD;
      actualWithdrawalNeeded = 0;
      // Taxes will be calculated after actual withdrawals are made
    }

    // Now actually withdraw from accts
    // Step 1: Withdraw RMDs from pre-tax accts (mandatory - regardless of priority)
    // A balance can fall short of its own RMD only after a catastrophic negative
    // return (the RMD was computed on the pre-growth balance), but when it does,
    // only what's there comes out — so totalRMD is re-stated to the amount actually
    // distributed. Everything downstream (taxable ordinary income, QCD eligibility,
    // the bracket-fill base, the reported `rmd` field) then reflects reality.
    let rmdWithdrawn = 0;
    accts.forEach(account => {
      if (isPreTaxAccount(account.type)) {
        const rmd = accountRMDs[account.id] || 0;
        if (rmd > 0) {
          const drawn = Math.min(Math.max(0, accountBalances[account.id]), rmd);
          accountBalances[account.id] -= drawn;
          rmdWithdrawn += drawn;
        }
      }
    });
    totalRMD = rmdWithdrawn;

    // Excess RMD is the RMD amount that exceeds what we actually need for spending.
    // Pre-retirement, ALL of the RMD is "excess" since we don't need it for spending.
    // Computed from the DISTRIBUTED figure above, so a short RMD can't reinvest
    // dollars that never left the account.
    let excessRMD = Math.max(0, totalRMD - actualWithdrawalNeeded);

    // Step 2: If RETIRED and we need more than RMD, withdraw based on user's priority
    // Pre-retirement, we do NOT withdraw extra even if income < desired spending
    // Pre-retirement this is 0 unless a dated expense went unfunded by pausing
    // contributions — in which case the solver above sized a real draw for it.
    const additionalRequested = Math.max(0, actualWithdrawalNeeded - totalRMD);
    let additionalNeeded = additionalRequested;

    // Get withdrawal priority (default: pretax, brokerage, roth)
    const priority = pi.withdrawalPriority || ['pretax', 'brokerage', 'roth'];
    
    // Helper to get account types for each category (using constants)
    // HSA is withdrawn in the 'brokerage' priority slot but tracked separately for tax
    const getAccountTypes = (category) => {
      switch(category) {
        case 'pretax': return PRE_TAX_TYPES;
        case 'roth': return ROTH_TYPES;
        case 'brokerage': return [...BROKERAGE_TYPES, ...HSA_TYPES];
        default: return [];
      }
    };
    
    // Withdraw in priority order
    // Track withdrawals by type for proper tax treatment. All four are reported
    // on the row so a year's draw can be decomposed by tax treatment; only
    // preTaxWithdrawals feeds the tax calculation itself.
    let preTaxWithdrawals = 0;
    let brokerageWithdrawals = 0;
    let rothWithdrawals = 0;
    // Qualified HSA draws are tax-free like a Roth draw, but they are NOT Roth
    // money — reimbursing medical costs and spending Roth principal are different
    // decisions with different balances behind them. Kept separate so a reader of
    // the row can tell them apart.
    let hsaQualifiedWithdrawals = 0;
    // Pre-tax dollars distributed before 59½ without an exception (§72(t) base).
    // RMDs can never be early (they start at 73/75), so only voluntary draws and
    // the conversion-tax draw contribute. Converting to Roth is NOT a
    // distribution and is not penalized — but pre-tax dollars pulled out to PAY
    // the conversion's tax bill are, and are booked below.
    let penalizedWithdrawals = 0;
    // Roth draws priced through the layers: dollars that hit an unseasoned
    // conversion, and earnings drawn while still taxable.
    let rothUnseasonedDrawn = 0, rothTaxableEarnings = 0;
    // Per-account cost-basis tracking: each brokerage account can have its own
    // costBasisPercent (e.g. 0.30 for an old account with deep gains, 0.95 for a new one).
    // We accumulate the actual capital gains and basis recovered to use them in tax calc.
    // Seeded with this year's qualified dividends: from here down, this variable
    // is "income taxed at preferential rates", i.e. realized gains + dividends.
    // Every downstream use (Pub 915 combined income, removal from the ordinary
    // federal base, LTCG stacking, the state gains-inclusive base, NIIT) applies
    // to dividends identically.
    // Gain on an asset sold this year above the §121 exclusion is long-term
    // capital gain, and joins the same bucket so it picks up every downstream
    // consequence without special-casing: LTCG stacking on ordinary income, the
    // Pub 915 combined-income base for Social Security, state taxation as
    // ordinary income, NIIT, and MAGI — which is what makes a large downsize
    // gain reach forward two years into IRMAA.
    let brokerageCapitalGains = brokerageDividends + assetSaleTaxableGain;
    let brokerageBasisRecovered = 0;
    // HSA withdrawals for qualified medical expenses are tax-free (not tracked for tax)
    
    // ── PRESERVE PRE-TAX FLOOR ────────────────────────────────────────────────
    // pi.rothConversionPreTaxFloor is labelled "Preserve Pre-Tax Floor" and the
    // app SUGGESTS a value sized from lifetime QCD giving plus low-bracket room.
    // It used to constrain conversions only, so with a pretax-first withdrawal
    // order spending drained straight through it — the balance the user asked to
    // preserve hit zero and QCDs (which need a live IRA at 70+) stopped working
    // for the rest of the plan. The floor now also holds back spending draws.
    //
    // It is deliberately SOFT: honoured while other categories can still fund the
    // year, abandoned when they cannot. A hard floor would invent an unfunded
    // shortfall for a household that actually has the money, just in the wrong
    // bucket. RMDs are never held back — they are mandatory regardless.
    const totalPreTaxNow = () => accts.reduce((sum, a) =>
      sum + (isPreTaxAccount(a.type) ? (accountBalances[a.id] || 0) : 0), 0);
    // How much pre-tax may still be drawn this pass before touching the floor.
    const preTaxDrawAllowance = (respectFloor) =>
      respectFloor && preTaxFloorAdj > 0 ? Math.max(0, totalPreTaxNow() - preTaxFloorAdj) : Infinity;

    // How much tax-free HSA room is left this year. Drawn down as the HSA is
    // tapped; once exhausted, further HSA withdrawals are ordinary income.
    let hsaQualifiedRemaining = hsaQualifiedBudget;
    let hsaNonQualifiedWithdrawals = 0;
    const hsaDrawAllowance = (respectFloor) =>
      respectFloor ? Math.max(0, hsaQualifiedRemaining) : Infinity;
    const anyHsaBalance = accts.some(a => isHSAAccount(a.type) && (accountBalances[a.id] || 0) > 0);
    // Bracket-fill order (see yearBracketFill above the solver). Pass 1 spends
    // pre-tax first up to the room and then holds it there; pass 2 lifts the
    // cap, because a bracket top is a preference and an unfunded year is not.
    const fillBracket = yearBracketFill.bracket;
    let bracketFillRoomLeft = yearBracketFill.room;
    let bracketFillDraw = 0;
    const bracketFillCap = (respectFloor) => (fillBracket && respectFloor) ? Math.max(0, bracketFillRoomLeft) : Infinity;

    // Pass 1 honours the floor and the HSA's qualified-expense limit; pass 2 only
    // runs if pass 1 left the year short. Deferring non-qualified HSA money to
    // the second pass is what a real household does — you do not volunteer a 20%
    // penalty while a taxable account still has money in it — and it keeps the
    // HSA intact for the medical costs it exists to cover.
    for (const respectFloor of [true, false]) {
      if (additionalNeeded <= 0) break;
      if (!respectFloor && preTaxFloorAdj <= 0 && !anyHsaBalance && !fillBracket) break; // nothing held back -> nothing to retry
    const passOrder = (fillBracket && respectFloor)
      ? ['pretax', ...priority.filter(c => c !== 'pretax')] : priority;
    for (const category of passOrder) {
      if (additionalNeeded <= 0) break;
      const categoryAccountTypes = getAccountTypes(category);
      accts.forEach(account => {
        if (categoryAccountTypes.includes(account.type) && additionalNeeded > 0) {
          const cap = isPreTaxAccount(account.type) ? Math.min(preTaxDrawAllowance(respectFloor), bracketFillCap(respectFloor))
                    : isHSAAccount(account.type) ? hsaDrawAllowance(respectFloor)
                    : Infinity;
          const withdrawal = Math.min(accountBalances[account.id], additionalNeeded, cap);
          if (withdrawal <= 0) return;
          accountBalances[account.id] -= withdrawal;
          additionalNeeded -= withdrawal;
          
          // Track withdrawal by type for tax purposes
          // HSA withdrawals for qualified medical expenses are tax-free
          if (isPreTaxAccount(account.type)) {
            preTaxWithdrawals += withdrawal;
            if (fillBracket && respectFloor) { bracketFillDraw += withdrawal; bracketFillRoomLeft -= withdrawal; }
            penalizedWithdrawals += withdrawal * penaltyShareFor(account);
          } else if (isBrokerageAccount(account.type)) {
            brokerageWithdrawals += withdrawal;
            // Apply this account's specific cost basis (default 0.50 if not set)
            const basisPct = (account.costBasisPercent !== undefined && account.costBasisPercent !== null)
              ? account.costBasisPercent
              : BROKERAGE_COST_BASIS_ESTIMATE;
            brokerageBasisRecovered += withdrawal * basisPct;
            brokerageCapitalGains += withdrawal * (1 - basisPct);
          } else if (isHSAAccount(account.type)) {
            // Split the draw at the qualified-expense line. The qualified part is
            // tax-free like a Roth; the rest is ordinary income, and carries a
            // 20% additional tax before 65.
            const qualified = Math.min(withdrawal, Math.max(0, hsaQualifiedRemaining));
            const nonQualified = withdrawal - qualified;
            hsaQualifiedRemaining -= qualified;
            hsaQualifiedWithdrawals += qualified;
            if (nonQualified > 0) {
              hsaNonQualifiedWithdrawals += nonQualified;
              preTaxWithdrawals += nonQualified; // ordinary income, same as an IRA draw
            }
          } else if (isRothAccount(account.type)) {
            rothWithdrawals += withdrawal;
            // Statutory order: basis, then conversions oldest-first (penalised
            // inside their five-year clock before 59½), then earnings.
            const rd = rothDrawFromLayers(rothLayers[account.id], withdrawal,
              account.owner === 'spouse' ? spouseAge : myAge, year, true);
            rothUnseasonedDrawn += rd.unseasonedConv;
            rothTaxableEarnings += rd.taxable;
            penalizedWithdrawals += rd.penalized;
            preTaxWithdrawals += rd.taxable;   // non-qualified earnings: ordinary income, same as an IRA draw
          }
        }
      });
      // Also draw from reinvestment pool when brokerage category is being accessed
      // The reinvestment pool is "fresh" money (after-tax RMDs reinvested), so basis = 100%
      // until it grows. We approximate by treating it as basis-heavy (only growth is taxable).
      if (category === 'brokerage' && additionalNeeded > 0 && excessReinvestmentPool > 0) {
        const poolWithdrawal = Math.min(excessReinvestmentPool, additionalNeeded);
        excessReinvestmentPool -= poolWithdrawal;
        additionalNeeded -= poolWithdrawal;
        brokerageWithdrawals += poolWithdrawal;
        // Pool is mostly basis (after-tax dollars); use a conservative 0.80 basis estimate
        brokerageBasisRecovered += poolWithdrawal * 0.80;
        brokerageCapitalGains += poolWithdrawal * 0.20;
      }
    }
    } // end floor pass

    // ── WHAT THE PORTFOLIO ACTUALLY DELIVERED ──────────────────────────────────
    // The solver sizes `requestedWithdrawal` from the spending target alone; it
    // has no view of account balances. Steps 1-2 above draw against real balances
    // and stop when they're empty, leaving the unfunded remainder in
    // `additionalNeeded`. Report the amount actually withdrawn — not the amount
    // asked for — so netIncome, totalIncome, totalTax, the charts, and the
    // guardrail withdrawal rate all describe money that exists. The gap is
    // surfaced as `unfundedShortfall` so the UI can say "this plan runs dry".
    // (Previously portfolioWithdrawal carried the request, and a fully depleted
    // plan kept reporting that it met its spending target every year.)
    portfolioWithdrawal = totalRMD + (additionalRequested - additionalNeeded);
    const unfundedShortfall = Math.max(0, requestedWithdrawal - portfolioWithdrawal);

    // Step 2.5: Calculate ACTUAL taxes based on withdrawal composition
    // Now that we know which accts were tapped, calculate proper taxes
    // Pre-tax withdrawals (including RMDs) are ordinary income
    // Brokerage withdrawals: assume cost basis is tax-free, remainder is long-term capital gains

    // Pre-tax dollars withdrawn FOR SPENDING — captured before the conversion
    // block adds the conversion and its tax draw to preTaxWithdrawals. QCD
    // eligibility below is based on these (charity is paid out of spending money;
    // conversion dollars went to the Roth, not to charity).
    const spendingPreTaxWithdrawals = preTaxWithdrawals;

    // ── ONE PRICE FOR A CONVERSION YEAR ──────────────────────────────────────
    // What the year owes on a given mix of income, component for component as the
    // final calculation below settles it. Sizing a conversion and paying its bill
    // both measure with this. They used to carry their own shorter versions, and
    // each thing those left out came back as money: the retirement-income
    // exemptions (Illinois, Mississippi, Iowa and Pennsylvania conversions drew
    // $4–7k a year for state tax that was never due), dividends and gains pushed
    // from the 0% rate into 15%, the early-withdrawal penalty on the draw, and
    // the ACA credit a conversion costs.
    //   ordinary  — every pre-tax dollar out this year, RMD and conversion included
    //   gains     — realized gains plus qualified dividends
    //   penalized — dollars of the funding draw carrying the 10% penalty
    const conversionYearQCD = (charitablePercent > 0 && isRetired && myAge >= QCD_START_AGE && !opts.disableQCD)
      ? Math.min(
          desiredIncome * (charitablePercent / 100),
          totalRMD + spendingPreTaxWithdrawals,
          (effectiveFilingStatus === 'married_joint' ? 2 : 1)
            * publishedFor('qcd', taxIndexYears, pi.inflationRate).table
            * publishedFor('qcd', taxIndexYears, pi.inflationRate).factor)
      : 0;
    const priceConversionYear = ({ ordinary, gains, penalized = 0 }) => {
      const nonSS = nonSSIncomeAfterDeduction + Math.max(0, ordinary - conversionYearQCD) + gains;
      const ssT = calculateSocialSecurityTaxableAmount(totalSocialSecurity, nonSS, effectiveFilingStatus);
      const agi = nonSS + ssT;
      const ordinaryBase = Math.max(0, agi - gains);
      const yearMagi = agi + preTaxDeduction;
      const fed = calculateFederalTax(ordinaryBase, effectiveFilingStatus, taxIndexYears, pi.inflationRate, fedOpts(yearMagi));
      const deduction = getFederalDeduction(effectiveFilingStatus, taxIndexYears, pi.inflationRate, fedOpts(yearMagi));
      const taxableGains = Math.max(0, gains - Math.max(0, deduction - ordinaryBase));
      const gainsTax = calculateCapitalGainsTax(taxableGains,
        Math.max(0, ordinaryBase - deduction) + taxableGains, effectiveFilingStatus, taxIndexYears, pi.inflationRate);
      const state = calculateStateTax(agi, pi.state, effectiveFilingStatus, taxIndexYears, pi.inflationRate, ssT, totalPension,
        { totalSS: totalSocialSecurity, federalTaxPaid: fed, primaryAge: myAge, spouseAge: spouseAge, qualifiedRetirementWithdrawals: ordinary });
      // IRMAA moves with this year's income only in the first two projection
      // years; after that the surcharge is fixed by the year before last, and
      // the conversion's own effect is funded as a known cost two years on.
      const irmaa = irmaaLookbackMAGI === null && age65Count > 0
        ? calculateIRMAASurcharge(yearMagi, effectiveFilingStatus, taxIndexYears, pi.inflationRate, age65Count).totalSurcharge : 0;
      const aca = acaGrossPremium > 0 ? acaCredit(agi + (totalSocialSecurity - ssT)).netPremium : 0;
      return fed + gainsTax + calculateNIIT(gains, yearMagi, effectiveFilingStatus) + state
        + penalized * EARLY_WITHDRAWAL_PENALTY_RATE + irmaa + aca;
    };
    // The accounts that pay a conversion's tax, in order. "Pay from brokerage"
    // means brokerage first, largest account first. If it cannot cover the bill
    // the rest follows the normal withdrawal order, because the tax is owed
    // either way: it used to go unpaid, which quietly took the money out of the
    // year's spending instead.
    const conversionFundingOrder = (balances) => {
      const normal = priority.flatMap(category => accts.filter(a => getAccountTypes(category).includes(a.type)));
      if (pi.rothConversionTaxSource !== 'brokerage') return normal;
      const first = accts.filter(a => isBrokerageAccount(a.type))
        .sort((a, b) => (balances[b.id] || 0) - (balances[a.id] || 0));
      return [...first, ...normal.filter(a => !first.includes(a))];
    };
    // What a draw of `amount` to pay the conversion's bill would add to the year,
    // taken in the same order the real draw takes it, without taking it.
    const conversionTaxDraw = (amount, balances) => {
      const out = { ordinary: 0, gains: 0, penalized: 0 };
      let need = amount;
      const take = (account) => {
        const w = Math.min(balances[account.id] || 0, need);
        if (!(w > 0)) return;
        need -= w;
        if (isPreTaxAccount(account.type)) {
          out.ordinary += w;
          out.penalized += w * penaltyShareFor(account);
        } else if (isBrokerageAccount(account.type)) {
          out.gains += w * (1 - (account.costBasisPercent ?? BROKERAGE_COST_BASIS_ESTIMATE));
        } else if (isRothAccount(account.type)) {
          const rd = rothDrawFromLayers(rothLayers[account.id], w,
            account.owner === 'spouse' ? spouseAge : myAge, year, false);
          out.ordinary += rd.taxable;
          out.penalized += rd.penalized;
        }
      };
      for (const account of conversionFundingOrder(balances)) if (need > 0) take(account);
      return out;
    };
    // The bill for a conversion, and the draw that pays it. Each feeds the other
    // (the draw is itself taxed), so they are walked up to where they agree.
    // `before` is the year's price without the conversion. `from` is a bill known
    // to be no larger than the answer (a smaller conversion's), to start nearer.
    const settleConversionBill = (ordinaryBefore, conversion, balances, before, from = 0) => {
      let bill = from, saving = 0, draw = conversionTaxDraw(from, balances);
      for (let i = 0; i < 40; i++) {
        const net = priceConversionYear({
          ordinary: ordinaryBefore + conversion + draw.ordinary,
          gains: brokerageCapitalGains + draw.gains, penalized: draw.penalized }) - before;
        // Below the poverty line there is no marketplace credit, so a conversion
        // that lifts income over it can save more than it costs.
        if (i === 0) saving = Math.max(0, -net);
        const next = Math.max(0, net);
        const settled = Math.abs(next - bill) < 1;
        bill = next;
        draw = conversionTaxDraw(bill, balances);
        if (settled) break;
      }
      return { bill, draw, saving };
    };

    // ── ROTH CONVERSION ──────────────────────────────────────────────────────────
    // If the user has configured a planned Roth conversion strategy, execute it now.
    // Conversions move money from the largest pre-tax account to the largest Roth account.
    // The converted amount is treated as ordinary income this year (increases taxable income
    // and can push more SS into the taxable range — all properly reflected in tax calculations below).
    // We skip conversions in years where:
    //   • The user is not yet in the conversion window (age < start or age > end)
    //   • There are no pre-tax funds available to convert
    //   • There is no Roth account to receive the funds
    conversionThrottled = false;
    let rothConversionThisYear = 0;
    // WHY this year's conversion is the size it is. The engine has always known
    // — the answer falls out of which clamp fired — but only the amount was ever
    // reported, which leaves a reader unable to tell a year that filled its
    // bracket from one that ran out of IRA to convert. Both look like a number.
    //   'none'    no conversion strategy configured
    //   'window'  outside the conversion start/end age window
    //   'ceiling' the target bracket or IRMAA tier ceiling bound it — the
    //             intended state: the year converted everything the rule allows
    //   'noRoom'  income already sat at or above the ceiling before converting
    //   'target'  fixed-amount mode delivered the full amount asked for
    //   'floor'   the preserve-pre-tax floor clipped it
    //   'balance' the source account ran out
    let conversionLimit = rothConversionModeOf(pi) === 'none' ? 'none' : 'window';
    let conversionTaxWithdrawal = 0; // Extra portfolio draw executed to pay the conversion's tax bill
    // Which conversion setting governs THIS year. One-target plans resolve to a
    // single synthesized stage spanning the whole window (smart defaults for an
    // unset start/end still apply, inside conversionStagesOf), so nothing about
    // an existing plan changes; a staged schedule picks the stage this age falls
    // in and the rest of the block below is unaware there was ever a choice.
    const conversionStage = conversionStageAt(pi, myAge);
    const conversionAmount = conversionStage ? conversionStage.amount : 0;
    const conversionBracket = conversionStage ? conversionStage.bracket : ''; // e.g. '22%', '24%', '32%'
    // IRMAA-fill mode. Mutually exclusive with bracket-fill within a stage; the
    // UI enforces that, and if both somehow arrive the IRMAA ceiling wins, since
    // it is the strictly more expensive limit to breach.
    const conversionIrmaaTier = conversionStage ? conversionStage.irmaaTier : null;

    if (conversionStage) {
      // Determine the target conversion amount for this year
      let targetConversion = 0;

      if (conversionBracket || conversionIrmaaTier !== null) {
        // ── BRACKET-FILL MODE ────────────────────────────────────────────────
        // Convert up to the top of the chosen bracket. Two things make this a
        // solve rather than a subtraction:
        //
        //  1. Bracket tops are TAXABLE-income figures (post-standard-deduction),
        //     but a conversion adds GROSS income. So the target must be grossed
        //     up by the deduction. The old code computed `currentTaxable` with a
        //     Math.max(0, …) floor, which silently discarded any unused deduction
        //     — under-converting by up to a full standard deduction in exactly
        //     the low-income bridge years this feature exists to exploit.
        //
        //  2. The conversion RAISES the taxable portion of Social Security
        //     (Pub 915 combined income), and that extra taxable SS consumes
        //     bracket room the conversion was about to use. Pricing it from the
        //     PRE-conversion taxable SS (one pass) overshot into the next
        //     bracket by roughly the taxable-SS amount for anyone collecting SS.
        //
        // Capital gains are deliberately kept OUT of the ordinary base: they
        // stack ABOVE ordinary income at preferential rates and consume no
        // ordinary bracket space. They do raise Pub 915 combined income, so they
        // stay in the taxable-SS base below.
        // (Not modeled: filling the ordinary bracket can push stacked gains from
        // the 0%/15% LTCG rate into 15%/20%. The bracket label refers to the
        // ordinary bracket, as the UI presents it.)
        // The tax year's own brackets — the ones the tax is computed on. The
        // edge used to be grown from today with the year's realized inflation,
        // which in 2027+ aimed every conversion a year's inflation below the
        // real edge, and in a simulation moved it with simulated prices.
        const baseBrackets = bracketsFor(effectiveFilingStatus, taxIndexYears, pi.inflationRate);
        // Full federal deduction including the 65+ amounts — every extra dollar of
        // deduction is another dollar of cheap conversion headroom. The senior
        // deduction's own phaseout depends on the conversion, so it is evaluated
        // inside the solve below rather than fixed here.
        const deductionAt = (magiForPhaseout) =>
          getFederalDeduction(effectiveFilingStatus, taxIndexYears, pi.inflationRate, fedOpts(magiForPhaseout));

        // Ordinary income already recognized this year, EXCLUDING SS and the
        // conversion itself. RMDs are ordinary income but tracked in totalRMD
        // separately from preTaxWithdrawals (which holds only the additional
        // voluntary pre-tax withdrawals beyond the RMD).
        // A QCD is excluded from income entirely, so pre-tax dollars destined for
        // charity are NOT part of the base the bracket has to accommodate.
        // Counting them made the fill under-convert by exactly the QCD every year
        // from 70 onward — surrendering cheap bracket room in precisely the years
        // a charitable retiree has the most of it. Mirrors the QCD calculation
        // further down; both are capped by pre-tax income actually withdrawn for
        // spending, since conversion dollars and the conversion-tax draw go to the
        // Roth and the IRS rather than to charity.
        const ordinaryBeforeConversion = Math.max(0,
          nonSSIncomeAfterDeduction + totalRMD + preTaxWithdrawals - conversionYearQCD);

        const bracketIdx = RATE_TO_BRACKET_IDX[conversionBracket];
        // In IRMAA mode the ceiling is a MAGI edge, so no bracket label is
        // needed; in bracket mode an unrecognized label is skipped rather than
        // silently falling back to 22%.
        const irmaaCeilingRaw = conversionIrmaaTier !== null
          ? irmaaTierCeiling(conversionIrmaaTier, effectiveFilingStatus, taxIndexYears, pi.inflationRate)
          : null;
        // A null ceiling means the top tier, which has no edge above it — there
        // is nothing left to avoid, so the mode has no opinion and converts 0
        // rather than converting without limit.
        const irmaaCap = irmaaCeilingRaw === null ? null
          : Math.max(0, irmaaCeilingRaw - IRMAA_FILL_SAFETY_MARGIN);
        if (conversionIrmaaTier !== null ? irmaaCap === null : bracketIdx === undefined) {
          targetConversion = 0;
        } else {
          const bracketCap = conversionIrmaaTier !== null
            ? Infinity : baseBrackets[bracketIdx].max;
          // Taxable income produced by converting X: the conversion plus the
          // extra taxable SS it drags in, less the deduction that X's own MAGI
          // supports. Capital gains are in the Pub 915 combined-income base (they
          // raise taxable SS) but not in the result (they stack above ordinary
          // income at preferential rates). `draw` is what paying the tax adds.
          const incomeAt = (X, draw) => {
            const ordinary = ordinaryBeforeConversion + X + draw.ordinary;
            const nonSS = ordinary + brokerageCapitalGains + draw.gains;
            const ssT = calculateSocialSecurityTaxableAmount(totalSocialSecurity, nonSS, effectiveFilingStatus);
            const yearMagi = nonSS + ssT + preTaxDeduction;
            return { magi: yearMagi, taxable: ordinary + ssT - deductionAt(yearMagi) };
          };
          // Taxable income is continuous and strictly increasing in X: each converted
          // dollar adds itself, up to $0.85 of newly taxable SS, and (inside the
          // senior-deduction phaseout band) up to $0.06 per person of lost
          // deduction. So the bracket top is found by bisection. A fixed-point
          // iteration alternates across the SS tier boundaries and converges too
          // slowly to land on the cent.
          // Upper bound: the answer with no taxable SS and the largest deduction
          // (both of which only move against the conversion as X grows).
          // Upper bound for the search. In bracket mode it is the answer with no
          // taxable SS and the largest deduction (both only move against the
          // conversion as X grows). In IRMAA mode the ceiling is already a MAGI
          // figure, so no deduction is added back — doing so would set the bound
          // a whole standard deduction too high, which is harmless for the
          // bisection but makes the "bound is the answer" shortcut wrong.
          const hiBound = conversionIrmaaTier !== null
            ? Math.max(0, irmaaCap - ordinaryBeforeConversion)
            : Math.max(0, bracketCap
                + deductionAt(ordinaryBeforeConversion + brokerageCapitalGains + preTaxDeduction)
                - ordinaryBeforeConversion);

          // ── THE CONVERSION'S OWN TAX BILL EATS BRACKET ROOM ─────────────────
          // Filling to the top of a bracket and then withdrawing MORE pre-tax to
          // pay the resulting tax pushes the year straight past that top — the
          // tax draw is ordinary income too. The overshoot equalled the tax draw
          // to the dollar: on a real plan, ~$14-19k/yr spilling from 22% into 24%
          // in exactly the years the feature exists to keep cheap.
          //
          // The draw follows the withdrawal order: pre-tax dollars are ordinary
          // income, brokerage gains raise MAGI and taxable SS but take no bracket
          // room of their own, and Roth dollars add nothing.
          const taxDrawAt = (X) => {
            const bal = {};
            accts.forEach(a => { bal[a.id] = accountBalances[a.id] || 0; });
            // The conversion leaves the largest pre-tax account first, as it does
            // below, so it is not there to fund its own bill.
            const largest = (test) => accts.filter(a => test(a.type)).reduce((best, a) => (!best || bal[a.id] > bal[best.id] ? a : best), null);
            const from = largest(isPreTaxAccount), to = largest(isRothAccount);
            const moved = from ? Math.min(X, bal[from.id]) : 0;
            if (from) bal[from.id] -= moved;
            if (to) bal[to.id] += moved;
            const settled = settleConversionBill(ordinaryNow, X, bal, priceNow, fits.bill);
            if (X > 0) lastTry = { X, bill: settled.bill };
            return settled.draw;
          };
          const ordinaryNow = totalRMD + preTaxWithdrawals;
          const priceNow = priceConversionYear({ ordinary: ordinaryNow, gains: brokerageCapitalGains });
          // The largest conversion found to fit so far. Every later try is larger.
          let fits = { X: 0, bill: 0 }, lastTry = null;

          // One bisection, two ceilings. MAGI is what IRMAA is measured on: no
          // deduction, and the pre-tax contributions added back. Both measures
          // rise with X, so the same search works for either.
          const measureAt = (X) => incomeAt(X, X > 0 ? taxDrawAt(X) : { ordinary: 0, gains: 0 })[
            conversionIrmaaTier !== null ? 'magi' : 'taxable'];
          const cap = conversionIrmaaTier !== null ? irmaaCap : bracketCap;

          if (hiBound <= 0 || measureAt(0) >= cap) {
            targetConversion = 0; // already at or past the ceiling before converting
            conversionLimit = 'noRoom';
          } else if (measureAt(hiBound) <= cap) {
            targetConversion = hiBound; // the bound is the answer
            conversionLimit = 'ceiling';
          } else {
            conversionLimit = 'ceiling';
            let lo = 0, hi = hiBound, atLo = measureAt(0) - cap, atHi = measureAt(hiBound) - cap;
            // Close in to sub-cent precision. The measure is a near-straight line
            // between kinks, so aim where a line between the two ends crosses,
            // stepping a hair past it each side in turn so both ends move; halve
            // instead on every third try, which bounds the search whatever the
            // shape (an IRMAA or ACA step is a jump, not a line).
            for (let i = 0; i < 120 && hi - lo > 0.005; i++) {
              const cross = lo + (hi - lo) * (atLo / (atLo - atHi)) + (i % 3 === 0 ? 0.002 : -0.002);
              const mid = i % 3 === 2 || !(cross > lo && cross < hi) ? (lo + hi) / 2 : cross;
              const at = measureAt(mid) - cap;
              if (at > 0) { hi = mid; atHi = at; } else { lo = mid; atLo = at; fits = lastTry; }
            }
            targetConversion = lo; // the side that never crosses the ceiling
          }
        }
      } else if (conversionAmount > 0) {
        // Fixed-amount mode. By default the entered amount is in TODAY's dollars
        // and is inflation-indexed each year, so it keeps filling the same REAL
        // bracket space as the brackets themselves inflate. With
        // rothConversionInflationAdjust === false, the same nominal amount is
        // converted every year instead.
        targetConversion = pi.rothConversionInflationAdjust === false
          ? conversionAmount
          : conversionAmount * inflationFactor;
        conversionLimit = 'target';
      }

      // Pre-tax floor: stop converting once total pre-tax would drop below the
      // user's preserved balance (entered in today's dollars, inflation-adjusted
      // here). Lets the user keep pre-tax funds for QCDs (need an IRA balance at
      // 70+) and for filling the low (0–12%) brackets each year, instead of
      // converting everything away. 0 = no floor (unchanged behavior).
      // Guardrail: throttle when the portfolio is materially below where it stood
      // when this programme started. Applied AFTER the ceiling solve — the target
      // is still "fill to the 24% bracket", this only decides how much of that
      // target is prudent this year — and BEFORE the balance clamp, so a
      // throttled year still reports its reason rather than looking like an
      // empty account.
      const guard = pi.rothConversionGuardrailEnabled ? {
        returnFloor: pi.rothConversionGuardrailReturnFloor ?? 0,
        floor: Math.min(1, Math.max(0, pi.rothConversionGuardrailFloor ?? 0)),
      } : null;
      // The PRIOR year's return, because that is the information a person
      // actually has when deciding in January — and because this year's own
      // return has not happened yet inside the loop either.
      if (guard && targetConversion > 0 && prevYearRow
          && prevYearRow.marketReturn !== undefined
          && prevYearRow.marketReturn < guard.returnFloor) {
        targetConversion *= guard.floor;
        conversionThrottled = true;
      }

      const floorToday = pi.rothConversionPreTaxFloor || 0;
      if (floorToday > 0 && targetConversion > 0) {
        const floorAdj = floorToday * inflationFactor;
        const totalPreTax = accts.filter(a => isPreTaxAccount(a.type))
          .reduce((s, a) => s + (accountBalances[a.id] || 0), 0);
        const floorCap = Math.max(0, totalPreTax - floorAdj);
        if (floorCap < targetConversion) conversionLimit = 'floor';
        targetConversion = Math.min(targetConversion, floorCap);
      }

      if (targetConversion > 0) {
        // Find the largest pre-tax account with available balance (source)
        const preTaxAccounts = accts.filter(a => isPreTaxAccount(a.type));
        const sourceAccount = preTaxAccounts.length > 0
          ? preTaxAccounts.reduce((best, a) =>
              (accountBalances[a.id] || 0) > (accountBalances[best.id] || 0) ? a : best,
              preTaxAccounts[0])
          : null;

        // Find the largest Roth account to receive the conversion (destination)
        const rothAccounts = accts.filter(a => isRothAccount(a.type));
        const destAccount = rothAccounts.length > 0
          ? rothAccounts.reduce((best, a) =>
              (accountBalances[a.id] || 0) > (accountBalances[best.id] || 0) ? a : best,
              rothAccounts[0])
          : null;

        if (sourceAccount && destAccount && (accountBalances[sourceAccount.id] || 0) > 0) {
          // Limit the conversion to what's actually available in the source account
          if (accountBalances[sourceAccount.id] < targetConversion) conversionLimit = 'balance';
          rothConversionThisYear = Math.min(targetConversion, accountBalances[sourceAccount.id]);
          // Move the money: reduce pre-tax, increase Roth
          accountBalances[sourceAccount.id] -= rothConversionThisYear;
          accountBalances[destAccount.id] = (accountBalances[destAccount.id] || 0) + rothConversionThisYear;
          // Every conversion is its own dated tranche with its own five-year clock.
          if (rothLayers[destAccount.id]) {
            rothLayers[destAccount.id].tranches.push({ year, remaining: rothConversionThisYear });
            if (rothLayers[destAccount.id].opened === null) rothLayers[destAccount.id].opened = year;
          }
          // The converted amount is ordinary income — add to pre-tax withdrawals for tax calculation
          preTaxWithdrawals += rothConversionThisYear;
          
          // Conversion creates an incremental tax bill on top of the spending
          // withdrawals the solver already sized. The cash for that bill has to
          // come from somewhere — either the user's chosen brokerage account, or
          // from the normal withdrawal priority. Either way, we account for the
          // tax-side effects (capital gains realized, ordinary income added) so
          // downstream tax calcs see the full picture (B5, B6).
          if (rothConversionThisYear > 0) {
            // Priced on top of the income the year ALREADY has: guaranteed income
            // plus the spending withdrawals executed above. The conversion itself
            // was added to preTaxWithdrawals just now.
            const ordinaryBefore = totalRMD + preTaxWithdrawals - rothConversionThisYear;
            const settled = settleConversionBill(ordinaryBefore, rothConversionThisYear, accountBalances,
              priceConversionYear({ ordinary: ordinaryBefore, gains: brokerageCapitalGains }));
            let conversionTaxNeeded = settled.bill;
            // The year's withdrawal was sized to pay the dearer premium. What the
            // conversion saved goes back into savings, as an RMD surplus does.
            if (settled.saving > 0) {
              conversionSaving = settled.saving;
              const home = accts.filter(a => a.type === 'brokerage')
                .reduce((best, a) => (!best || accountBalances[a.id] > accountBalances[best.id]) ? a : best, null);
              if (home) accountBalances[home.id] += conversionSaving; else excessReinvestmentPool += conversionSaving;
            }

            // Take it. The bill already includes the tax on this draw.
            for (const account of conversionFundingOrder(accountBalances)) {
              if (conversionTaxNeeded <= 0) break;
              const w = Math.min(accountBalances[account.id], conversionTaxNeeded);
              if (!(w > 0)) continue;
              accountBalances[account.id] -= w;
              conversionTaxNeeded -= w;
              conversionTaxWithdrawal += w;
              if (isPreTaxAccount(account.type)) {
                preTaxWithdrawals += w;
                // Paying the conversion tax out of pre-tax dollars IS a
                // distribution, so it carries the §72(t) penalty even though
                // the conversion itself does not.
                penalizedWithdrawals += w * penaltyShareFor(account);
              } else if (isBrokerageAccount(account.type)) {
                brokerageWithdrawals += w;
                const basisPct = (account.costBasisPercent !== undefined && account.costBasisPercent !== null)
                  ? account.costBasisPercent
                  : BROKERAGE_COST_BASIS_ESTIMATE;
                brokerageBasisRecovered += w * basisPct;
                brokerageCapitalGains += w * (1 - basisPct);
              } else if (isRothAccount(account.type)) {
                rothWithdrawals += w;
                const rd = rothDrawFromLayers(rothLayers[account.id], w,
                  account.owner === 'spouse' ? spouseAge : myAge, year, true);
                rothUnseasonedDrawn += rd.unseasonedConv;
                rothTaxableEarnings += rd.taxable;
                penalizedWithdrawals += rd.penalized;
                preTaxWithdrawals += rd.taxable;
              } else if (isHSAAccount(account.type)) {
                // NOTE: unlike the spending path above, this conversion-tax
                // draw does not split at the qualified-expense line — it
                // treats the whole draw as tax-free. Pre-existing behaviour,
                // left as-is here; funding a Roth conversion's tax bill from
                // an HSA is a corner of a corner. Reported under the HSA
                // field rather than the Roth one so the row stays honest
                // about which account the money left.
                hsaQualifiedWithdrawals += w;
              }
            }
            conversionBillUnpaid = conversionTaxNeeded;
          }
        }
      }
    }
    // ─────────────────────────────────────────────────────────────────────────────
    // Roth withdrawals are tax-free
    
    // Calculate QCD (Qualified Charitable Distribution) if applicable
    // QCDs allow direct IRA-to-charity transfers that:
    // 1. Can start at age 70½ (before RMDs begin)
    // 2. Are NOT included in taxable income
    // 3. Still allow taking the standard deduction (better than itemizing)
    // 4. If RMDs have started, QCDs count toward satisfying the RMD
    // Note: qcdAmount and charitablePercent are declared in outer scope above the isRetired block
    
    // NOTE: this is the SECOND copy of the QCD eligibility rule — `canDoQCD`
    // above gates the withdrawal solver's estimate, this one gates the actual
    // computation. They differ (this adds isRetired) and have to move together:
    // switching the exclusion off in one but not the other leaves the solver
    // grossing up for tax on income the tax step then excludes anyway, which is
    // not "no QCD", it is an incoherent third state.
    if (charitablePercent > 0 && isRetired && myAge >= QCD_START_AGE && !opts.disableQCD) {
      // Calculate desired charitable giving as % of retirement spending
      const charitableGiving = desiredIncome * (charitablePercent / 100);
      
      // QCD annual limit per person for the tax year (see the solver's note).
      const qcdF = publishedFor('qcd', taxIndexYears, pi.inflationRate);
      const adjustedQCDLimit = qcdF.table * qcdF.factor;
      
      // For married couples, each spouse can do their own QCD from their own IRA
      const householdQCDLimit = effectiveFilingStatus === 'married_joint' ? adjustedQCDLimit * 2 : adjustedQCDLimit;
      
      // QCD can come from any IRA withdrawal taken for spending (RMD or voluntary).
      // The engine models QCDs as re-labeling part of those withdrawals as a direct
      // IRA→charity transfer, so the cap is the pre-tax INCOME actually withdrawn —
      // not the remaining account balance. (The old balance-based cap zeroed the QCD
      // in the year pre-tax depleted even though the withdrawals happened, and could
      // exclude more income than was ever withdrawn. It also disagreed with the
      // spending solver's estimate, leaving net income short of desired spending.)
      // Conversion dollars and the conversion-tax draw are NOT QCD-eligible: they
      // went to the Roth / the IRS, not to charity.
      const qcdEligibleIncome = totalRMD + spendingPreTaxWithdrawals;

      // QCD is limited to:
      // 1. The charitable giving amount (what you want to give)
      // 2. Pre-tax dollars actually withdrawn for spending this year
      // 3. The annual QCD limit
      // Note: We can do QCD even if there's no RMD yet (age 70-74)
      if (qcdEligibleIncome > 0) {
        qcdAmount = Math.min(charitableGiving, qcdEligibleIncome, householdQCDLimit);
      }
    }
    
    // Ordinary income from withdrawals is reduced by QCD amount
    // QCD is excluded from taxable income entirely
    const ordinaryIncomeFromWithdrawals = Math.max(0, totalRMD + preTaxWithdrawals - qcdAmount);
    
    // For brokerage withdrawals, capital gains and basis recovered are tracked
    // per-account during the withdrawal loop (each account has its own costBasisPercent).
    // This is more accurate than applying a single global cost-basis assumption.
    const capitalGainsFromWithdrawals = brokerageCapitalGains;
    
    // CRITICAL: Recalculate SS taxable amount with actual withdrawal income.
    // Capital gains ARE included in finalNonSSIncome because they count toward the IRS
    // "combined income" formula that determines how much SS is taxable (Pub 915). They are
    // removed from the *federal ordinary* tax base below and taxed separately at preferential
    // 0/15/20% rates. State tax (most states, including Alabama, tax LT gains as ordinary
    // income) keeps the gains-inclusive figure via finalTotalTaxableIncome.
    const finalNonSSIncome = nonSSIncomeAfterDeduction + ordinaryIncomeFromWithdrawals + capitalGainsFromWithdrawals;
    const finalTaxableSS = calculateSocialSecurityTaxableAmount(
      totalSocialSecurity, finalNonSSIncome, effectiveFilingStatus
    );
    finalTotalTaxableIncome = finalNonSSIncome + finalTaxableSS; // Updates outer-scope let (finalNonSSIncome is already net of preTaxDeduction)
    finalTaxableSS_out = finalTaxableSS; // Update outer-scope for year push

    // ── FEDERAL ORDINARY TAX ───────────────────────────────────────────────────
    // Capital gains receive preferential federal rates, so they must NOT be taxed at
    // ordinary bracket rates. Remove them from the ordinary base here; the LTCG tax is
    // added separately below. (Previously the gains were left in this base AND taxed again
    // via calculateCapitalGainsTax — double taxation that materially overstated federal tax.)
    const federalOrdinaryTaxableIncome = Math.max(0, finalTotalTaxableIncome - capitalGainsFromWithdrawals);
    // MAGI ≈ AGI with certain deductions added back. finalTotalTaxableIncome already
    // includes capital gains and the taxable portion of SS, with the pre-tax contribution
    // deduction removed — so we add only that deduction back here. Derived BEFORE the
    // federal tax because it drives the senior-deduction phaseout (and, further down,
    // the NIIT threshold and the IRMAA lookback record).
    const magi = finalTotalTaxableIncome + preTaxDeduction;

    // Does the detailed current-year return replace this year's figures? Decided
    // here, after the withdrawal solver has run, because one of the gates is
    // whether a draw happened (see detailedCurrentYearDecision).
    const detailedDecision = detailedCurrentYearDecision({
      yearsFromNow, year, pi, currentYearReturn: opts.currentYearReturn,
      portfolioWithdrawal, rothConversion: rothConversionThisYear,
    });
    const detailedFields = detailedDecision.apply ? taxFieldsFromReturn(opts.currentYearReturn) : null;
    // Everything downstream that reports or looks up MAGI uses this, so the real
    // figure reaches the t+2 IRMAA lookback rather than a reconstructed one.
    const reportedMagi = detailedFields ? detailedFields.magi : magi;
    federalTax = calculateFederalTax(federalOrdinaryTaxableIncome, effectiveFilingStatus, taxIndexYears, pi.inflationRate, fedOpts(magi));
    // Retirement income exempt in some states: pension only (401k/IRA withdrawals are NOT exempt)
    const finalRetirementIncome = totalPension;
    // For IL/MS/PA, ALL qualified retirement distributions (pre-tax 401k/IRA + RMDs) are also
    // exempt — pass that figure via extraParams so calculateStateTax can subtract it (B9).
    const qualifiedRetirementWithdrawals = preTaxWithdrawals + totalRMD;
    // extraParams carry what the configured states need (federal deductibility,
    // ages for age-based exclusions); `detail` brings back the taxable income the
    // state calculation actually used, for the year's Tax Snapshot.
    const stateDetail = {};
    const stateExtraParams = { totalSS: totalSocialSecurity, federalTaxPaid: federalTax, primaryAge: myAge, spouseAge: spouseAge, qualifiedRetirementWithdrawals, detail: stateDetail };
    stateTax = calculateStateTax(finalTotalTaxableIncome, pi.state, effectiveFilingStatus, taxIndexYears, pi.inflationRate, finalTaxableSS, finalRetirementIncome, stateExtraParams);
    const stateTaxableIncome = stateDetail.taxableIncome || 0;

    // Determine the LTCG stacking position. The "income below the gains" is ordinary
    // taxable income with capital gains EXCLUDED (federalOrdinaryTaxableIncome), after the
    // standard deduction. calculateCapitalGainsTax expects TOTAL taxable income (ordinary +
    // gains) and derives the stacking point internally, so we pass ordinary-after-deduction
    // PLUS the gains. (Previously this used finalTotalTaxableIncome, which already contained
    // the gains, then added them again — placing the gains too high in the brackets.)
    // When ordinary income is less than the standard deduction, IRS Qualified Dividends and
    // Capital Gain Tax Worksheet absorbs the unused deduction against the gains (line 5 clamps
    // to 0). Mirror that by reducing the taxable-gains figure by any unused deduction.
    // Full federal deduction including the 65+ amounts — they reduce ordinary
    // taxable income, so gains stack lower in the LTCG brackets.
    const adjustedDeduction = getFederalDeduction(effectiveFilingStatus, taxIndexYears, pi.inflationRate, fedOpts(magi));
    const unusedDeduction = Math.max(0, adjustedDeduction - federalOrdinaryTaxableIncome);
    const taxableGains = Math.max(0, capitalGainsFromWithdrawals - unusedDeduction);
    const taxableOrdinaryIncome = Math.max(0, federalOrdinaryTaxableIncome - adjustedDeduction);

    // Add capital gains tax on brokerage withdrawals using tiered rates (0%/15%/20%)
    const capitalGainsTax = calculateCapitalGainsTax(
      taxableGains,
      taxableOrdinaryIncome + taxableGains,
      effectiveFilingStatus,
      taxIndexYears,
      pi.inflationRate
    );
    federalTax += capitalGainsTax;
    
    // Add NIIT (3.8% surtax) for high earners on investment income
    // Investment income includes: realized capital gains + dividends/interest from
    // the entire brokerage portfolio (not just the withdrawn portion).
    // Use a 2% dividend/interest yield on the start-of-year brokerage balance
    // (totalBrokerageBalance was computed before withdrawals).
    const totalInvestmentIncome = capitalGainsFromWithdrawals; // realized gains + dividends
    // `magi` was derived above the federal ordinary tax (it drives the senior-
    // deduction phaseout). Capital gains are ALREADY in finalTotalTaxableIncome;
    // an earlier version added them a second time, overstating MAGI and pushing
    // IRMAA tiers / NIIT too high whenever there were brokerage gains.
    // Record this year's MAGI so years t+2 onward can apply the IRMAA lookback.
    magiByYear[yearsFromNow] = reportedMagi;
    const niitTax = calculateNIIT(totalInvestmentIncome, magi, effectiveFilingStatus);
    federalTax += niitTax;

    // ── §72(t) EARLY WITHDRAWAL PENALTY ────────────────────────────────────────
    // 10% additional federal tax on pre-59½ distributions without an exception.
    // Added here alongside the capital-gains tax and NIIT — i.e. AFTER the state
    // tax was priced off `federalTaxPaid`, matching how those two are handled
    // (Alabama's federal deductibility uses the ordinary tax only).
    const earlyWithdrawalPenalty = penalizedWithdrawals * EARLY_WITHDRAWAL_PENALTY_RATE;
    federalTax += earlyWithdrawalPenalty;
    // §223(f)(4): 20% additional tax on non-qualified HSA distributions before
    // 65. At 65 and beyond the penalty vanishes and the withdrawal is simply
    // ordinary income — already counted above via preTaxWithdrawals.
    const hsaPenalty = myAge < HSA_PENALTY_END_AGE
      ? hsaNonQualifiedWithdrawals * HSA_NONQUALIFIED_PENALTY_RATE : 0;
    federalTax += hsaPenalty;

    // ── DETAILED CURRENT-YEAR OVERRIDE ────────────────────────────────────────
    // Applied here, after every federal component has been summed, so it
    // replaces the finished figure rather than racing the pieces that build it.
    // The engine's own numbers are kept alongside: a projection whose year 0
    // silently disagrees with the Current Year tab is worse than one that shows
    // both and lets you see the gap.
    let engineFederalTax = null, engineStateTax = null;
    if (detailedFields) {
      engineFederalTax = federalTax;
      engineStateTax = stateTax;
      federalTax = detailedFields.federalTax;
      stateTax = detailedFields.stateTax;
    }

    // ── MEDICARE IRMAA SURCHARGE ──────────────────────────────────────────────
    // IRMAA adds surcharges to Part B and Part D premiums for high-income beneficiaries.
    // Based on MAGI from TWO YEARS PRIOR (real Medicare lookback), applied against
    // this year's inflation-indexed thresholds. The first two projection years have
    // no MAGI history and fall back to current-year MAGI as an approximation.
    // Each Medicare-eligible person (age 65+) pays their own surcharge.
    let irmaaSurcharge = 0;
    let irmaaInfo = null; // IRMAA tier detail for display components
    const numMedicareEligible = age65Count; // same predicate as the 65+ deductions
    if (numMedicareEligible > 0) {
      const irmaaMAGI = irmaaLookbackMAGI !== null ? irmaaLookbackMAGI : reportedMagi;
      const irmaaResult = calculateIRMAASurcharge(irmaaMAGI, effectiveFilingStatus, taxIndexYears, pi.inflationRate, numMedicareEligible);
      irmaaSurcharge = irmaaResult.totalSurcharge;
      // Store IRMAA detail for display components (avoids independent recalculation).
      // tier/premium fields describe the surcharge being PAID this year (lookback MAGI).
      const irmaaDetail = calculateIRMAA(irmaaMAGI, effectiveFilingStatus, taxIndexYears, pi.inflationRate);
      irmaaInfo = { tier: irmaaDetail.tier, totalAnnual: irmaaDetail.totalAnnual,
        partBAnnual: irmaaDetail.partBAnnual, partDAnnual: irmaaDetail.partDAnnual,
        partBMonthly: irmaaDetail.partBMonthly, partDMonthly: irmaaDetail.partDMonthly };
      // distToNextTier is PLANNING info: headroom in THIS year's MAGI before the
      // surcharge that lands two years from now crosses a tier. Hence THIS year's
      // MAGI against thresholds inflated to `yearsFromNow + 2` — the year the
      // surcharge will actually be paid.
      //
      // Left undefined in the top tier: there is no further cliff to fall off,
      // and reporting a distance of 0 or Infinity would both read as "you are
      // about to cross something".
      const nextTier = nextIRMAAThreshold(reportedMagi, effectiveFilingStatus, taxIndexYears + 2, pi.inflationRate);
      if (nextTier) irmaaInfo.distToNextTier = Math.round(nextTier.distance);
    }
    
    // ── ACA PREMIUM: settle from final MAGI ────────────────────────────────────
    // The solver worked from estimates; price the year's actual net premium from
    // the settled income figure (finalTotalTaxableIncome = AGI incl. gains and
    // taxable SS, net of the pre-tax deduction).
    let acaSubsidy = 0, acaNetPremium = 0, acaFplPercent = null;
    if (acaGrossPremium > 0) {
      const finalACAMagi = finalTotalTaxableIncome + (totalSocialSecurity - finalTaxableSS);
      const finalACA = acaCredit(finalACAMagi);
      acaSubsidy = finalACA.subsidy;
      acaNetPremium = finalACA.netPremium;
      acaFplPercent = finalACA.fplPercent;
    }

    // Update total taxes for downstream calculations
    const totalTaxes = federalTax + stateTax;
    
    // Step 3: Add excess RMD to brokerage (after paying taxes)
    // The excess RMD is money you were forced to withdraw but don't need to spend
    // After paying taxes on it, the remainder gets reinvested in brokerage
    if (excessRMD > 0) {
      // Calculate the ACTUAL marginal tax on the excess RMD by differencing taxes WITH vs.
      // WITHOUT it. The excess RMD is ordinary income, so for the FEDERAL marginal we use a
      // base that EXCLUDES capital gains (consistent with the federal ordinary tax above —
      // gains are taxed separately and are unaffected by the RMD). For STATE we use the
      // gains-INCLUSIVE base (most states, incl. Alabama, tax gains as ordinary income).
      // Removing the excess also lowers the taxable portion of SS (Pub 915 combined income).
      const nonSSWithoutExcess = Math.max(0, finalNonSSIncome - excessRMD);
      const taxableSSWithoutExcess = calculateSocialSecurityTaxableAmount(
        totalSocialSecurity, nonSSWithoutExcess, effectiveFilingStatus
      );
      // Federal: gains-excluded ordinary base, with and without the excess RMD.
      // (nonSSWithoutExcess derives from finalNonSSIncome, which is already net of preTaxDeduction.)
      const fedOrdinaryWithoutExcess = Math.max(0, nonSSWithoutExcess - capitalGainsFromWithdrawals + taxableSSWithoutExcess);
      // Each side is priced at its OWN MAGI so the senior deduction's 6% phaseout
      // shows up in the marginal rate — dropping the excess RMD restores deduction,
      // which is a real part of what that RMD costs.
      const magiWithoutExcess = Math.max(0, nonSSWithoutExcess + taxableSSWithoutExcess + preTaxDeduction);
      const fedTaxWithoutExcess = calculateFederalTax(fedOrdinaryWithoutExcess, effectiveFilingStatus, taxIndexYears, pi.inflationRate, fedOpts(magiWithoutExcess));
      const fedTaxWithExcess = calculateFederalTax(federalOrdinaryTaxableIncome, effectiveFilingStatus, taxIndexYears, pi.inflationRate, fedOpts(magi));
      // State: gains-inclusive base, without the excess RMD (compare against the already-
      // computed `stateTax`, which is the gains-inclusive with-excess figure).
      const stateBaseWithoutExcess = Math.max(0, nonSSWithoutExcess + taxableSSWithoutExcess);
      const stateTaxWithoutExcess = calculateStateTax(
        stateBaseWithoutExcess, pi.state, effectiveFilingStatus, taxIndexYears, pi.inflationRate,
        taxableSSWithoutExcess, finalRetirementIncome,
        { totalSS: totalSocialSecurity, federalTaxPaid: fedTaxWithoutExcess, primaryAge: myAge, spouseAge: spouseAge,
          qualifiedRetirementWithdrawals: Math.max(0, qualifiedRetirementWithdrawals - excessRMD) }
      );
      // Marginal tax = tax(with excess) − tax(without excess), attributable to excessRMD.
      // (Capital gains / NIIT / IRMAA aren't driven by the excess RMD here.)
      const marginalTax = Math.max(0, (fedTaxWithExcess - fedTaxWithoutExcess) + (stateTax - stateTaxWithoutExcess));
      const afterTaxExcess = Math.max(0, excessRMD - marginalTax);
      
      // Find the largest brokerage account to add to (B8: was .find() which silently picked
      // the first by array order, causing inconsistent draws across call sites).
      const largestBrokerage = accts
        .filter(a => a.type === 'brokerage')
        .reduce((best, a) => (!best || accountBalances[a.id] > accountBalances[best.id]) ? a : best, null);
      if (largestBrokerage) {
        accountBalances[largestBrokerage.id] += afterTaxExcess;
      } else {
        // No brokerage account exists — track excess in the synthetic reinvestment bucket
        excessReinvestmentPool += afterTaxExcess;
      }
    }

    // Deposit non-taxable one-time income (inheritance, gifts, home sale proceeds)
    // into the largest brokerage account (B8).
    if (oneTimeNontaxableIncome > 0) {
      const largestBrokerage = accts
        .filter(a => a.type === 'brokerage')
        .reduce((best, a) => (!best || accountBalances[a.id] > accountBalances[best.id]) ? a : best, null);
      if (largestBrokerage) {
        accountBalances[largestBrokerage.id] += oneTimeNontaxableIncome;
      } else {
        excessReinvestmentPool += oneTimeNontaxableIncome;
      }
    }
    
    // Step 4: Apply remaining half-year growth to all accts (after withdrawals).
    // Combined with pre-withdrawal half-growth above, total annual growth = (1+cagr).
    // This is the half-year convention — funds withdrawn earlier in the year
    // earn the pre-withdrawal half; funds remaining at year end earn both halves.
    // Second half-year growth — re-uses yrOverride from the pre-withdrawal site
    // above so both halves apply the same marketReturn: (1+r)^0.5 * (1+r)^0.5 = 1+r.
    accts.forEach(account => {
      // Clamp at -1: a return below -100% is impossible for a long-only position
      // and would make Math.pow(1+r, 0.5) NaN, which then silently counts as a
      // surviving portfolio in the Monte Carlo success tally.
      const growthRate = Math.max(-1, overrideRateFor(account));
      const halfGrowth = Math.pow(1 + growthRate, 0.5);
      accountBalances[account.id] = Math.max(0, accountBalances[account.id]) * halfGrowth;
    });
    // Grow the excess reinvestment pool's remaining half (for users without brokerage accounts)
    const poolGrowthRate2 = Math.max(-1, yrOverride ? yrOverride.marketReturn : reinvestmentGrowthRate);
    excessReinvestmentPool *= Math.pow(1 + poolGrowthRate2, 0.5);
    
    // Calculate final balances (after withdrawals and growth)
    // HSA is its own bucket. It used to fall through to the `else` and be
    // reported as brokerage, which was wrong in two directions at once: its
    // withdrawals were booked as pre-tax while its balance sat in brokerage, and
    // the after-tax legacy passed it to heirs at face value like stepped-up
    // brokerage — when a non-spouse beneficiary owes ordinary income tax on the
    // entire balance in the year of death (IRC §223(f)(8)(B)). Measured on a
    // $500K HSA held to 90: after-tax legacy overstated by $677K.
    let finalPreTaxBalance = 0, finalRothBalance = 0, finalBrokerageBalance = 0, finalHSABalance = 0;
    accts.forEach(account => {
      if (isPreTaxAccount(account.type)) {
        finalPreTaxBalance += accountBalances[account.id];
      } else if (isRothAccount(account.type)) {
        finalRothBalance += accountBalances[account.id];
      } else if (isHSAAccount(account.type)) {
        finalHSABalance += accountBalances[account.id];
      } else {
        finalBrokerageBalance += accountBalances[account.id];
      }
    });
    // Include reinvested excess RMDs in brokerage balance
    finalBrokerageBalance += Math.round(excessReinvestmentPool);
    
    // Weighted average growth rate across all accounts (for Coast FIRE and the Stress Test baseline).
    // Numerator and denominator both range over real accounts ONLY. The excess
    // reinvestment pool is deliberately excluded from both: it has no per-account
    // cagr, so folding it into the denominator alone (as the old code did via
    // finalBrokerageBalance) silently diluted the weighted rate toward zero.
    let weightedCAGR = 0.07; // fallback
    let weightedSum = 0, weightBase = 0;
    accts.forEach(a => {
      const bal = accountBalances[a.id] || 0;
      weightedSum += bal * (a.cagr || 0); // missing cagr must not poison the weighted average with NaN
      weightBase += bal;
    });
    if (weightBase > 0) {
      weightedCAGR = weightedSum / weightBase;
    }
    
    // Calculate non-liquid assetList (for legacy planning)
    let totalAssetValue = 0;
    let totalAssetDebt = 0;
    assetList.forEach(asset => {
      // A sold asset leaves the balance sheet in the year of sale — its value has
      // already been converted to cash and swept into the portfolio, so carrying
      // it here as well would double-count it in net worth and legacy.
      if (asset.saleAge) {
        const ownerAge = asset.owner === 'spouse' ? spouseAge : myAge;
        if (ownerAge >= asset.saleAge) return;
      }
      const assetValue = asset.value * Math.pow(1 + (asset.appreciationRate || 0), yearsFromNow);
      totalAssetValue += Math.max(0, assetValue); // Don't go negative for depreciating assetList
      totalAssetDebt += remainingMortgageAt(asset, myAge, yearsFromNow, pi);
    });
    const netAssetValue = totalAssetValue - totalAssetDebt;
    
      // What the year actually delivered after every tax was settled on the
    // withdrawal that was really taken — not on the composition the solver
    // estimated. The two differ, and that difference is why a year can miss its
    // target by hundreds of dollars while the solver's own loop reports
    // convergence: the loop converges on its estimate, then step 2.5 re-prices
    // the real draw. The residual is measured HERE, on the delivered figure,
    // because that is the number a reader would check.
    const deliveredNet = earnedIncome + totalGuaranteedIncome + portfolioWithdrawal
      + conversionTaxWithdrawal - federalTax - stateTax - totalFICA - irmaaSurcharge;
    // Only meaningful when the WITHDRAWAL solver was what set the year's
    // income: a voluntary draw beyond the RMD, in retirement, with the target
    // fundable. A year where Social Security or a forced RMD exceeds spending
    // over-delivers on purpose, and that is not a miss. A conversion year counts:
    // the draw that pays its tax is in conversionTaxWithdrawal and the tax itself
    // in federalTax and stateTax, so the two have to cancel. (These years were
    // left out until v2.70.0 as "the wrong yardstick". The yardstick was right;
    // the conversion's bill was priced differently from the tax then charged.)
    // Only a bill the whole portfolio could not pay is excused.
    const solverEngaged = isRetired && (portfolioWithdrawal > totalRMD + 1)
      && unfundedShortfall <= 0 && conversionBillUnpaid <= 1;
    // Measured against the SAME target the solver funds (adjustedDesiredIncome,
    // with the ACA premium as finally priced). It used to leave out one-time and
    // recurring expenses, so a year that funded a $178,000 roof to within $4 was
    // reported as a $177,996 over-delivery and solverConverged:false — in 8% of
    // random plans, every one of them a correct year. A yardstick that differs
    // from the thing being measured reports its own difference as the error.
    solverResidual = solverEngaged
      ? (desiredIncome + oneTimeExpenseTotal + healthcareExpense + totalRecurringExpenses
         + Math.round(acaNetPremium)) - (deliveredNet - conversionSaving)
      : 0;

    years.push({
      year, myAge, spouseAge,
      // Offset from today (0 = current year). Distinct from the tax-table
      // index (taxIndexYears, measured from BASE_TAX_YEAR); this one drives
      // spending/COLA growth. Exposed so callers that re-price a row — the
      // survivor comparison, for one — can re-derive a stream's amount.
      yearsFromNow,
      desiredIncome: Math.round(desiredIncome),
      earnedIncome: Math.round(earnedIncome),
      socialSecurity: Math.round(totalSocialSecurity),
      ssShortfallReduction: Math.round(ssShortfallReduction),
      pension: Math.round(totalPension),
      otherIncome: Math.round(totalOtherIncome),
      // Annuities: payouts received this year (inside pension above), the part
      // excluded from tax as return of premium, and any premium paid this year.
      annuityIncome: Math.round(annuityIncome),
      annuityExcluded: Math.round(annuityExcluded),
      annuityPremium: Math.round(annuityPremiumThisYear),
      totalGuaranteedIncome: Math.round(totalGuaranteedIncome),
      portfolioWithdrawal: Math.round(portfolioWithdrawal),
      // Spending dollars the portfolio could not supply this year (0 in a funded
      // plan). > 0 means the plan is short: netIncome below the spending target.
      unfundedShortfall: Math.round(unfundedShortfall),
      rmd: Math.round(totalRMD),
      excessRMD: Math.round(excessRMD),
      qcd: Math.round(qcdAmount),
      // Qualified dividends thrown off by taxable accounts this year. Taxable
      // whether or not anything was sold; included in taxableIncome and magi.
      brokerageDividends: Math.round(brokerageDividends),
      // Realized long-term gains booked this year (brokerage draws x (1 - basis)).
      // Exposed because without it the federal tax on a row cannot be reconciled:
      // preferential income is taxed at 0/15/20%, and dividends alone don't
      // account for it once a taxable account is being drawn down.
      realizedCapitalGains: Math.round(Math.max(0, brokerageCapitalGains - brokerageDividends)),
      // Asset sales, reported separately so the UI can explain a spike in tax.
      // A downsize can produce the largest single-year capital gain in a whole
      // plan, and without these the year just looks inexplicably expensive.
      assetSaleProceeds: Math.round(assetSaleProceeds),
      assetSaleTaxableGain: Math.round(assetSaleTaxableGain),
      assetSaleExcludedGain: Math.round(assetSaleExcludedGain),
      rothConversion: Math.round(rothConversionThisYear), // Planned Roth conversion executed this year
      // What bound the conversion — see conversionLimit above. Reported so a
      // roadmap can say "filled the 24% bracket" versus "the IRA ran dry"
      // instead of showing two identical-looking dollar figures.
      // Whether the guardrail cut this year's conversion. Reported so a year that
      // converted less than its target reads as a deliberate pause rather than
      // an unexplained dip.
      rothConversionThrottled: conversionThrottled,
      // Which stage of a staged schedule governed this year. Undefined on a
      // one-target plan, so a chart or table can key off its presence rather
      // than special-casing the label "Stage 1".
      rothConversionStage: conversionStage ? conversionStage.label : undefined,
      rothConversionLimit: conversionThrottled ? 'guardrail'
        : rothConversionThisYear > 0 ? conversionLimit
        : (conversionLimit === 'ceiling' || conversionLimit === 'target' ? 'balance' : conversionLimit),
      conversionTaxWithdrawal: Math.round(conversionTaxWithdrawal), // Extra portfolio draw that paid the conversion's tax bill
      charitableGiving: Math.round(isRetired ? desiredIncome * (charitablePercent / 100) : 0),
      totalIncome: Math.round(earnedIncome + totalGuaranteedIncome + portfolioWithdrawal + conversionTaxWithdrawal),
      // Tax computation intermediate values (for display components to consume)
      // Contributions NOT made this year because a dated pre-retirement expense
      // consumed them. > 0 means saving was paused to pay for something.
      contributionsPaused: Math.round(contributionsPaused),
      preTaxDeduction: Math.round(preTaxDeduction), // Pre-tax retirement contributions (above-the-line deduction)
      nonSSIncome: Math.round(nonSSIncome), // Non-SS income before pre-tax deduction (used for SS taxation display)
      taxableSS: Math.round(finalTaxableSS_out), // Taxable portion of SS benefits (IRS combined income formula)
      taxableIncome: Math.round(finalTotalTaxableIncome), // Federal taxable income (after pre-tax deduction, before standard deduction)
      // The total federal deduction actually applied this year: standard deduction
      // + the §63(f) 65+ amount + the OBBBA senior deduction net of its phaseout.
      // Exposed so display components show the same figure the tax used instead of
      // re-deriving a plain standard deduction and disagreeing with the engine.
      federalDeduction: Math.round(adjustedDeduction),
      age65Count, // living people 65+ (drives Medicare/IRMAA billing)
      age65OnReturn, // people 65+ the tax return covers (includes a decedent in their final year)
      magi: Math.round(reportedMagi), // Modified Adjusted Gross Income (gains-inclusive AGI with pre-tax deduction added back)
      stateTaxableIncome: Math.round(stateTaxableIncome), // State taxable income after SS/retirement exclusions and deduction
      federalTax: Math.round(federalTax),
      // federalTax is a total: ordinary brackets PLUS preferential gains, NIIT
      // and the two penalties. Reporting only the total meant a view could show
      // "federal tax" and a bracket walk that did not add up to it, with no way
      // to say where the difference went. Broken out so the parts are nameable.
      federalOrdinaryTax: Math.round(federalTax) - Math.round(capitalGainsTax)
                        - Math.round(niitTax) - Math.round(earlyWithdrawalPenalty)
                        - Math.round(hsaPenalty),
      capitalGainsTax: Math.round(capitalGainsTax),
      niitTax: Math.round(niitTax),
      // Present only on year 0, and only when the Current Year tab supplied a
      // return. `detailedCurrentYear` says the override took; when it did not,
      // `detailedCurrentYearReason` says why, so a view can explain the
      // difference instead of leaving the user to notice it.
      detailedCurrentYear: !!detailedFields,
      detailedCurrentYearReason: detailedDecision.reason,
      detailedCurrentYearMessage: detailedDecision.message || null,
      // What the engine itself would have said. Kept so the two views can be
      // reconciled rather than quietly diverging.
      engineFederalTax: engineFederalTax === null ? null : Math.round(engineFederalTax),
      engineStateTax: engineStateTax === null ? null : Math.round(engineStateTax),
      // §72(t) additional tax, already included in federalTax above. Broken out
      // so the UI can show it as its own line — it is the dominant cost of an
      // early-retirement withdrawal plan and shouldn't hide inside "federal tax".
      earlyWithdrawalPenalty: Math.round(earlyWithdrawalPenalty),
      // HSA money drawn beyond qualified medical expenses: ordinary income, and
      // penalised before 65. Reported so a year that suddenly costs more tax can
      // be explained rather than just observed.
      hsaQualifiedBudget: Math.round(hsaQualifiedBudget),
      hsaNonQualifiedWithdrawals: Math.round(hsaNonQualifiedWithdrawals),
      hsaPenalty: Math.round(hsaPenalty),
      penalizedWithdrawals: Math.round(penalizedWithdrawals),
      // The year's draw decomposed by tax treatment. preTaxWithdrawals is the
      // ordinary-income base (RMDs + voluntary pre-tax + the non-qualified HSA
      // share + any pre-tax conversion-tax draw); the other three are reported
      // for explanation, not used in the tax arithmetic. Qualified HSA draws are
      // tax-free like Roth draws but are tracked apart from them — spending Roth
      // principal and reimbursing a medical bill are different decisions.
      preTaxWithdrawals: Math.round(preTaxWithdrawals),
      brokerageWithdrawals: Math.round(brokerageWithdrawals),
      rothWithdrawals: Math.round(rothWithdrawals),
      hsaQualifiedWithdrawals: Math.round(hsaQualifiedWithdrawals),
      stateTax: Math.round(stateTax),
      ficaTax: Math.round(totalFICA), // Employee FICA (SS + Medicare) on earned income
      irmaaSurcharge: Math.round(irmaaSurcharge), // Medicare IRMAA surcharge (Part B + Part D above standard)
      irmaaInfo, // IRMAA tier detail { tier, totalAnnual, partBAnnual, partDAnnual, distToNextTier }
      ssEarningsTestReduction: Math.round(ssEarningsTestReduction), // SS benefits withheld due to earnings test
      // Healthcare and recurring expense data (from unified model).
      // The ACA net premium (MAGI-priced in this loop) is folded into the totals
      // here — calculateHealthcareExpenses only counted the people.
      healthcareExpense: healthcareExpense + Math.round(acaNetPremium), // Total healthcare costs this year
      healthcarePre65: healthcareResult.pre65 + Math.round(acaNetPremium),
      // ACA marketplace detail (pre65Coverage === 'aca' and someone is retired & under 65)
      acaGrossPremium: Math.round(acaGrossPremium),
      acaSubsidy: Math.round(acaSubsidy),
      acaNetPremium: Math.round(acaNetPremium),
      acaFplPercent: acaFplPercent !== null ? Math.round(acaFplPercent) : null,
      healthcareMedicare: healthcareResult.medicare,
      healthcareLTC: healthcareResult.ltc,
      recurringExpenses: totalRecurringExpenses, // Total categorized recurring expenses
      recurringExpensesByCategory: recurringResult.byCategory, // Breakdown by category
      // Summed from the ROUNDED components rather than rounding the unrounded
      // sum. The two differ by a dollar or two, which sounds immaterial until two
      // views of the same year disagree: the Dashboard's tax line plots this
      // field while a breakdown adds up the parts, and a reader who checks one
      // against the other finds a discrepancy with no explanation. Being off by
      // $1 in a planning projection costs nothing; being visibly inconsistent
      // costs the reader's confidence in every other number on the page.
      totalTax: Math.round(federalTax) + Math.round(stateTax)
              + Math.round(totalFICA) + Math.round(irmaaSurcharge),
      netIncome: Math.round(deliveredNet),
      filingStatus: effectiveFilingStatus, // Actual filing status used (may differ from input after survivor event)
      preTaxBalance: Math.round(finalPreTaxBalance),
      rothBalance: Math.round(finalRothBalance),
      brokerageBalance: Math.round(finalBrokerageBalance),
      hsaBalance: Math.round(finalHSABalance),
      totalPortfolio: Math.round(finalPreTaxBalance + finalRothBalance + finalBrokerageBalance + finalHSABalance),
      weightedCAGR,
      // The return actually applied to the portfolio this year: the scenario
      // override when one is driving the run (Monte Carlo, a historical
      // sequence, the stress test), otherwise the plan's own blended growth
      // rate. Exposed because a conversion guardrail — and anything else that
      // wants to react to a bad year — needs to know what the market did, not
      // what the balance did.
      marketReturn: yrOverride ? yrOverride.marketReturn : weightedCAGR, // Balance-weighted average growth rate across all accounts
      assetValue: Math.round(totalAssetValue),
      assetDebt: Math.round(totalAssetDebt),
      netAssetValue: Math.round(netAssetValue),
      totalNetWorth: Math.round(finalPreTaxBalance + finalRothBalance + finalBrokerageBalance + finalHSABalance + netAssetValue),
      // Per-account balances snapshot (used by individual account view in Accounts tab)
      perAccountBalances: accts.reduce((obj, a) => {
        obj[a.id] = Math.round(accountBalances[a.id] || 0);
        return obj;
      }, {}),
      // Per-account contributions snapshot (used by contribution view in Accounts tab)
      perAccountContributions: { ...accountContributions },
      // One-time events that occurred this year
      oneTimeEvents: yearEvents.length > 0 ? yearEvents : undefined,
      oneTimeExpense: Math.round(oneTimeExpenseTotal),
      oneTimeIncome: Math.round(oneTimeTaxableIncome + oneTimeNontaxableIncome),
      // Survivor modeling status
      survivorEvent: survivorEvent || undefined,
      effectiveFilingStatus: effectiveFilingStatus !== pi.filingStatus ? effectiveFilingStatus : undefined,
      primaryAlive, spouseAlive,
      // Guardrails (only when a spending rule is active)
      guardrailMultiplier: spendingRule ? guardrailMultiplier : undefined,
      guardrailEvent,
      guardrailInflation,
      guardrailAdjustment: spendingRule ? Math.round(guardrailAdjustment) : undefined,
      // The withdrawal a withdrawal-led strategy chose this year, before the
      // plan's modelled costs were paid on top of it.
      strategyDraw: strategyDraw !== null ? Math.round(strategyDraw) : undefined,
      guardrailRate: spendingRule && guardrailRate !== undefined ? guardrailRate : undefined,
      guardrailTargetRate: spendingRule && guardrailTargetRate !== undefined && guardrailTargetRate !== null ? guardrailTargetRate : undefined,
      // Withdrawal solver diagnostics. solverResidual is what the year still
      // missed its spending target by AFTER taxes were settled on the real draw
      // (dollars; positive = under-delivered). Zero when nothing needed solving.
      // solverConverged uses a $100 line rather than the loop's $10: the loop's
      // tolerance is about its estimate, this is about the delivered year, and
      // a two-figure miss on a six-figure draw is noise, not a defect.
      solverResidual: Math.round(solverResidual),
      solverIterations,
      solverConverged: Math.abs(solverResidual) < 100,
      // Roth 5-year clock. Dollars this year's draws took from conversions still
      // inside their clock (each penalised, already inside
      // earlyWithdrawalPenalty), non-qualified earnings drawn (ordinary income),
      // and what remains locked at year end — the figure to read before
      // counting the Roth as spendable.
      rothUnseasonedDrawn: Math.round(rothUnseasonedDrawn),
      rothTaxableEarnings: Math.round(rothTaxableEarnings),
      // Bracket-fill withdrawal order: the bracket in force, the pre-tax room
      // it had this year, and the pre-tax spending actually drawn inside it.
      bracketFillBracket: fillBracket,
      bracketFillRoom: Math.round(yearBracketFill.room),
      bracketFillDraw: Math.round(bracketFillDraw),
      rothUnseasoned: Math.round(accts.reduce((t, a) => isRothAccount(a.type)
        ? t + Math.min(accountBalances[a.id] || 0,
            rothUnseasonedTotal(rothLayers[a.id], year, a.owner === 'spouse' ? spouseAge : myAge)) : t, 0)),
    });

    // Guardrails bookkeeping: remember this row for next year's rate check, and
    // anchor the target withdrawal rate at the FIRST retirement year's actual rate
    // (unless the caller supplied initialWithdrawalRate explicitly).
    prevYearRow = years[years.length - 1];
    if (spendingRule) {
      const thisRow = years[years.length - 1];
      if (guardrailAnchorRate === null && isRetired) {
        // The paper's initial rate: the first retirement year's withdrawal over
        // the portfolio it was taken from — the balance at the START of that
        // year, which is the end of the one before (or, for a plan that begins
        // retired, this year's end plus what was taken out of it).
        const startBal = guardrailPrevYear ? guardrailPrevYear.totalPortfolio
          : thisRow.totalPortfolio + spendingWithdrawalOf(thisRow);
        if (startBal > 0) guardrailAnchorRate = spendingWithdrawalOf(thisRow) / startBal;
      }
      guardrailPrevYear = thisRow;
    }

    // After both spouses are dead, stop generating rows (B7). Otherwise the loop
    // would keep producing zero-income, untouched-balance rows out to legacyAge,
    // skewing charts and any end-of-plan aggregates. Only fires when survivor
    // mode is on — single filers never trip this.
    if (survivorEnabled && !primaryAlive && !spouseAlive) break;
  }
  return years;
}

// ── AI-PROPOSED PLAN EDITS ───────────────────────────────────────────────────
// An assistant that can change the plan has to be a PROPOSER, not an editor.
// The model emits a patch; this module decides whether the patch is even
// expressible against the plan's real shape, and the caller re-runs
// computeProjections on the PROPOSED state so the reader sees the consequence
// before accepting it. The model never touches storage, never runs the engine,
// and cannot invent a field.
//
// That split is the whole design. The engine stays the single source of truth
// — the README's governing rule — and a hallucinated number can be wrong but
// never silent: it shows up in the diff as a before → after pair, priced by the
// same projection that prices every other change.
//
// Scalar fields are type-checked against the CURRENT value in the plan rather
// than a hardcoded field list, so a field added to personalInfo next month is
// editable without touching this table — and a key that is NOT already in the
// plan is rejected, which is what stops an invented `inflationRatePercent` from
// becoming a real (and permanently ignored) field.

// Whole-plan keys the model may never reach, whatever it asks for. Anything
// that governs how the file is read rather than what the plan says.
const PLAN_PATCH_FORBIDDEN = new Set(['schemaVersion', 'version', 'exportDate', 'scenarios', 'id']);

// Every rate in this plan is a DECIMAL FRACTION — 0.03 means 3% — with exactly
// one exception. charitableGivingPercent is whole percent, because the engine
// divides it by 100. That inconsistency is real, and it is the single likeliest
// thing for a language model to get wrong by a factor of 100, so it is stated
// here rather than left to be inferred from a field name.
const PLAN_FIELD_NOTES = {
  'personalInfo.charitableGivingPercent': 'WHOLE PERCENT (5 means 5%), unlike every other rate in this plan',
  'personalInfo.inflationRate': 'decimal fraction: 0.03 = 3%',
  'personalInfo.heirTaxRate': 'decimal fraction',
  'personalInfo.medicalInflation': 'decimal fraction',
  'personalInfo.withdrawalPriority': "order to draw down: any permutation of ['pretax','brokerage','roth']",
  'personalInfo.rothConversionIrmaaTier': 'integer tier index, or null for "not this mode"',
  'personalInfo.rothConversionBracket': "'', '22%', '24%' or '32%'",
  'personalInfo.guardrailBandPct': 'decimal fraction: 0.20 = a 20% band either side of the target rate',
  'personalInfo.guardrailAdjustPct': 'decimal fraction of the PORTFOLIO withdrawal moved per trip: 0.10 = 10%',
  'personalInfo.guardrailFloorPct': 'decimal fraction of plan spending never cut below; 0 = no floor',
  'personalInfo.guardrailTarget': "'schedule' (the plan's own expected path) or 'classic' (the first-year rate)",
};

const WITHDRAWAL_BUCKETS = ['pretax', 'brokerage', 'roth'];

// Collections need an explicit field list: a NEW row has no current value to
// infer a type from.
const PLAN_COLLECTIONS = {
  accounts: {
    label: 'account',
    required: ['name', 'type', 'balance'],
    fields: {
      name: { type: 'string' },
      type: { type: 'enum', values: ['401k', 'roth_401k', '403b', 'roth_403b', 'roth_ira', 'traditional_ira', 'brokerage', '457b', 'roth_457b', 'hsa'] },
      balance: { type: 'number', min: 0, unit: 'dollars' },
      contributionMode: { type: 'enum', values: ['fixed', 'percent'] },
      contribution: { type: 'number', min: 0, unit: 'dollars/yr', note: "fixed mode only" },
      contributionGrowth: { type: 'number', unit: 'rate', note: 'fixed mode only; ignored in percent mode' },
      employeePercent: { type: 'number', unit: 'rate', note: "percent mode only: 0.08 = 8% of the owner's salary" },
      employerMatchPercent: { type: 'number', unit: 'rate', note: 'percent mode only' },
      cagr: { type: 'number', unit: 'rate' },
      startAge: { type: 'number', unit: 'age' },
      stopAge: { type: 'number', unit: 'age', note: 'exclusive — contributions stop the year this age is reached' },
      owner: { type: 'enum', values: ['me', 'spouse', 'joint'] },
      contributor: { type: 'enum', values: ['me', 'spouse'] },
      costBasisPercent: { type: 'number', unit: 'rate', note: 'brokerage only' },
    },
  },
  incomeStreams: {
    label: 'income stream',
    // startAge/endAge are required, unlike accounts and expenses where the
    // window can be defaulted honestly. A stream's startAge is not bookkeeping:
    // for social_security it IS the claim age, and it drives the reduction or
    // delayed-credit factor and the spousal benefit. Guessing one would be
    // inventing a decision the reader never made. The model has the plan in
    // front of it and can state both.
    required: ['name', 'type', 'amount', 'startAge', 'endAge'],
    fields: {
      name: { type: 'string' },
      type: { type: 'enum', values: ['earned_income', 'social_security', 'pension', 'business', 'rental', 'annuity', 'other'] },
      amount: { type: 'number', min: 0, unit: 'dollars/yr' },
      startAge: { type: 'number', unit: 'age' },
      endAge: { type: 'number', unit: 'age', note: 'INCLUSIVE — the stream still pays in this year' },
      cola: { type: 'number', unit: 'rate' },
      owner: { type: 'enum', values: ['me', 'spouse', 'joint'], note: "'joint' survives the death of either spouse" },
      pia: { type: 'number', min: 0, unit: 'dollars/mo', note: 'social_security only: primary insurance amount, MONTHLY' },
      todaysDollars: { type: 'boolean', note: "true when `amount` is quoted in today's dollars (how SSA states it)" },
      taxable: { type: 'boolean' },
      survivorBenefitPercent: { type: 'number', unit: 'rate', note: 'pension only' },
      survivorBenefitAmount: { type: 'number', min: 0, unit: 'dollars/yr', note: 'pension only: flat survivor election' },
      premium: { type: 'number', min: 0, unit: 'dollars', note: 'annuity only: single premium; with fundedFrom, the projection BUYS the contract at purchaseAge' },
      purchaseAge: { type: 'number', unit: 'age', note: 'annuity only: owner age the premium is paid (defaults to startAge)' },
      fundedFrom: { type: 'enum', values: ['pretax', 'brokerage', 'roth', 'none'], note: "annuity only: which account type pays the premium; 'pretax' + a later startAge is a QLAC" },
      survivorBenefit: { type: 'boolean', note: 'pension or annuity: joint-and-survivor election' },
      survivorBenefitRate: { type: 'number', unit: 'rate', note: 'pension or annuity: share continuing to the survivor (0.5, 0.75, 1)' },
    },
  },
  assets: {
    label: 'asset',
    required: ['name', 'type', 'value'],
    fields: {
      name: { type: 'string' },
      type: { type: 'enum', values: ['real_estate', 'business', 'vehicle', 'collectibles', 'other'] },
      value: { type: 'number', min: 0, unit: 'dollars' },
      appreciationRate: { type: 'number', unit: 'rate' },
      mortgage: { type: 'number', min: 0, unit: 'dollars' },
      mortgagePayoffAge: { type: 'number', unit: 'age', nullable: true },
      costBasis: { type: 'number', min: 0, unit: 'dollars' },
      saleAge: { type: 'number', unit: 'age', nullable: true },
    },
  },
  oneTimeEvents: {
    label: 'one-time event',
    required: ['name', 'type', 'amount', 'age'],
    fields: {
      name: { type: 'string' },
      type: { type: 'enum', values: ['expense', 'taxable_income', 'nontaxable_income'] },
      amount: { type: 'number', min: 0, unit: 'dollars' },
      age: { type: 'number', unit: 'age', note: "the OWNER's age in the year it happens" },
      owner: { type: 'enum', values: ['me', 'spouse'] },
      inflationAdjusted: { type: 'boolean' },
    },
  },
  recurringExpenses: {
    label: 'recurring expense',
    required: ['name', 'amount'],
    fields: {
      name: { type: 'string' },
      category: { type: 'enum', values: ['housing', 'healthcare', 'transportation', 'travel', 'education', 'insurance', 'caregiving', 'debt_payment', 'long_term_care', 'other'] },
      amount: { type: 'number', min: 0, unit: 'dollars/yr' },
      startAge: { type: 'number', unit: 'age' },
      endAge: { type: 'number', unit: 'age' },
      inflationRate: { type: 'number', unit: 'rate' },
      owner: { type: 'enum', values: ['me', 'spouse'] },
    },
  },
};

// The machine-readable contract handed to the model. Built from the live plan
// so the field list and the CURRENT values are one document — the model is
// told what it may change and what the value is now, which is most of what
// keeps it from proposing a no-op or a wrong-magnitude edit.
const planPatchSchema = (state = {}) => {
  const pi = state.personalInfo || {};
  const scalars = {};
  Object.keys(pi).sort().forEach(k => {
    if (PLAN_PATCH_FORBIDDEN.has(k)) return;
    const v = pi[k];
    scalars[k] = {
      type: Array.isArray(v) ? 'array' : (v === null ? 'number|string|null' : typeof v),
      current: v,
      ...(PLAN_FIELD_NOTES[`personalInfo.${k}`] ? { note: PLAN_FIELD_NOTES[`personalInfo.${k}`] } : {}),
    };
  });
  const collections = {};
  Object.entries(PLAN_COLLECTIONS).forEach(([key, spec]) => {
    collections[key] = {
      label: spec.label,
      requiredOnAdd: spec.required,
      fields: spec.fields,
      currentRows: (state[key] || []).map(r => ({ id: r.id, name: r.name, type: r.type })),
    };
  });
  return { personalInfo: scalars, collections };
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Check one value against one field spec. Returns an error string or null.
const checkFieldValue = (value, spec, path) => {
  if (spec.nullable && value === null) return null;
  switch (spec.type) {
    case 'string':
      if (typeof value !== 'string') return `${path} must be a string`;
      if (!value.trim()) return `${path} must not be empty`;
      if (value.length > 120) return `${path} is too long (max 120 characters)`;
      return null;
    case 'boolean':
      return typeof value === 'boolean' ? null : `${path} must be true or false`;
    case 'enum':
      return spec.values.includes(value) ? null
        : `${path} must be one of: ${spec.values.join(', ')}`;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return `${path} must be a finite number`;
      if (spec.min !== undefined && value < spec.min) return `${path} must be at least ${spec.min}`;
      if (spec.max !== undefined && value > spec.max) return `${path} must be at most ${spec.max}`;
      return null;
    default:
      return `${path} has no validation rule`;
  }
};

// A value that is probably off by 100x. Not an error — the diff shows the
// before and after, and a human decides — but worth saying out loud, because
// "inflationRate: 0.03 → 7" and "inflationRate: 0.03 → 0.07" look equally
// plausible in a sentence and completely different in a projection.
const magnitudeWarning = (path, before, after) => {
  if (typeof before !== 'number' || typeof after !== 'number') return null;
  if (before > 0 && before < 1 && Math.abs(after) >= 1) {
    return `${path} is currently ${before} (a decimal fraction); ${after} would be ${after * 100}× larger — did you mean ${after / 100}?`;
  }
  return null;
};

// Validate a whole patch against a plan state. Never mutates; never throws.
// Returns every op with its own verdict so a partly-bad patch can still show
// the reader what the good half would do.
const validatePlanPatch = (state, patch) => {
  const ops = Array.isArray(patch) ? patch : (patch && Array.isArray(patch.ops) ? patch.ops : null);
  if (!ops) return { ok: false, ops: [], errors: ['The patch must be a list of operations.'] };
  if (ops.length === 0) return { ok: false, ops: [], errors: ['The patch contains no operations.'] };
  if (ops.length > 40) return { ok: false, ops: [], errors: [`The patch has ${ops.length} operations; 40 is the limit.`] };

  const results = ops.map((raw, index) => {
    const out = { index, op: raw && raw.op, target: raw && raw.target, raw, valid: false, error: null, warnings: [] };
    if (!isPlainObject(raw)) { out.error = 'Operation must be an object.'; return out; }
    const { op, target } = raw;

    if (op === 'set') {
      if (target !== 'personalInfo') {
        out.error = `'set' only applies to personalInfo; use add/update/remove for ${target}.`;
        return out;
      }
      const field = raw.field;
      if (typeof field !== 'string' || !field) { out.error = 'set requires a field name.'; return out; }
      if (PLAN_PATCH_FORBIDDEN.has(field)) { out.error = `${field} cannot be changed.`; return out; }
      const pi = state.personalInfo || {};
      if (!Object.prototype.hasOwnProperty.call(pi, field)) {
        out.error = `personalInfo has no field '${field}'.`;
        return out;
      }
      const before = pi[field];
      const after = raw.value;
      // withdrawalPriority is the one array; it must stay a permutation.
      if (field === 'withdrawalPriority') {
        if (!Array.isArray(after) || after.length !== WITHDRAWAL_BUCKETS.length
            || WITHDRAWAL_BUCKETS.some(b => !after.includes(b))) {
          out.error = `withdrawalPriority must be a permutation of ${JSON.stringify(WITHDRAWAL_BUCKETS)}.`;
          return out;
        }
      } else if (before === null) {
        if (after !== null && typeof after !== 'number' && typeof after !== 'string') {
          out.error = `personalInfo.${field} must be a number, a string, or null.`;
          return out;
        }
      } else if (typeof after !== typeof before) {
        out.error = `personalInfo.${field} is a ${typeof before}; got ${after === null ? 'null' : typeof after}.`;
        return out;
      } else if (typeof after === 'number' && !Number.isFinite(after)) {
        out.error = `personalInfo.${field} must be a finite number.`;
        return out;
      }
      const warn = magnitudeWarning(`personalInfo.${field}`, before, after);
      if (warn) out.warnings.push(warn);
      out.field = field;
      out.before = before;
      out.after = after;
      out.valid = true;
      return out;
    }

    const spec = PLAN_COLLECTIONS[target];
    if (!spec) {
      out.error = `Unknown target '${target}'. Valid targets: personalInfo, ${Object.keys(PLAN_COLLECTIONS).join(', ')}.`;
      return out;
    }
    const rows = Array.isArray(state[target]) ? state[target] : [];

    if (op === 'remove') {
      const row = rows.find(r => r && r.id === raw.id);
      if (!row) { out.error = `No ${spec.label} with id ${JSON.stringify(raw.id)}.`; return out; }
      out.row = row;
      out.valid = true;
      return out;
    }

    if (op !== 'add' && op !== 'update') {
      out.error = `Unknown operation '${op}'. Valid: set, add, update, remove.`;
      return out;
    }

    const values = raw.values;
    if (!isPlainObject(values)) { out.error = `${op} requires a 'values' object.`; return out; }

    let row = null;
    if (op === 'update') {
      row = rows.find(r => r && r.id === raw.id);
      if (!row) { out.error = `No ${spec.label} with id ${JSON.stringify(raw.id)}.`; return out; }
    }

    const cleaned = {};
    for (const [field, value] of Object.entries(values)) {
      if (field === 'id') { out.error = 'id is assigned by the app and cannot be set.'; return out; }
      const fspec = spec.fields[field];
      if (!fspec) {
        out.error = `${spec.label} has no field '${field}'. Valid: ${Object.keys(spec.fields).join(', ')}.`;
        return out;
      }
      const err = checkFieldValue(value, fspec, `${target}.${field}`);
      if (err) { out.error = err; return out; }
      if (op === 'update') {
        const warn = magnitudeWarning(`${spec.label} ${row.name || raw.id}: ${field}`, row[field], value);
        if (warn) out.warnings.push(warn);
      }
      cleaned[field] = value;
    }

    if (op === 'add') {
      const missing = spec.required.filter(f => cleaned[f] === undefined);
      if (missing.length) {
        out.error = `A new ${spec.label} needs ${missing.join(', ')}.`;
        return out;
      }
    } else if (Object.keys(cleaned).length === 0) {
      out.error = `update changes nothing.`;
      return out;
    }

    out.values = cleaned;
    out.row = row;
    out.valid = true;
    return out;
  });

  return {
    ok: results.every(r => r.valid),
    ops: results,
    errors: results.filter(r => !r.valid).map(r => `Operation ${r.index + 1}: ${r.error}`),
  };
};

// A row the model adds has to be as complete as one the account form would
// build, or it is inert the moment it is approved. The form defaults the
// contribution window from the plan; the patch layer never did, and startAge /
// stopAge are not in `required` — so an approved "add a 401(k) I put $20,000 a
// year into" landed as an account that funded nothing, forever.
//
// Requiring the fields instead would push the guess onto the model. Defaulting
// them here puts the same values a person would have got, per owner, and leaves
// them visible and editable in the Accounts tab afterwards.
const patchRowDefaults = (target, values, pi = {}) => {
  if (!isPlainObject(values)) return values;
  const spouse = values.owner === 'spouse';
  const age = spouse ? pi.spouseAge : pi.myAge;
  const ret = spouse ? pi.spouseRetirementAge : pi.myRetirementAge;
  const out = { ...values };
  if (target === 'accounts') {
    if (!Number.isFinite(out.startAge) && Number.isFinite(age)) out.startAge = age;
    if (!Number.isFinite(out.stopAge) && Number.isFinite(ret)) out.stopAge = ret;
    return out;
  }
  // An expense with no window is ignored entirely, which makes a plan look
  // CHEAPER than it is — the dangerous direction to be wrong in. Unlike a
  // stream's claim age there is nothing to guess here: an expense the reader
  // did not bound runs from now to the end of the plan.
  if (target === 'recurringExpenses') {
    if (!Number.isFinite(out.startAge) && Number.isFinite(age)) out.startAge = age;
    if (!Number.isFinite(out.endAge)) out.endAge = planHorizonAge(pi);
    return out;
  }
  return out;
};

// Apply the VALID operations of a patch to a plan state, returning a new state.
// Invalid ones are skipped rather than throwing: the caller has already shown
// the reader which ones failed and why, and half a reviewed change is better
// than an exception in a render.
const applyPlanPatch = (state, patch, { nextId } = {}) => {
  const verdict = validatePlanPatch(state, patch);
  const next = { ...state, personalInfo: { ...(state.personalInfo || {}) } };
  Object.keys(PLAN_COLLECTIONS).forEach(k => {
    next[k] = Array.isArray(state[k]) ? state[k].slice() : [];
  });

  // Ids must be unique across the whole patch, not just against the plan —
  // two adds in one patch that both read `max + 1` would collide, and the
  // second row would then be un-editable because every lookup finds the first.
  let seed = 0;
  Object.keys(PLAN_COLLECTIONS).forEach(k => {
    next[k].forEach(r => { if (r && Number.isFinite(r.id) && r.id > seed) seed = r.id; });
  });
  const mintId = nextId || (() => { seed += 1; return seed; });

  const applied = [];
  verdict.ops.forEach(o => {
    if (!o.valid) return;
    if (o.op === 'set') {
      next.personalInfo[o.field] = o.after;
    } else if (o.op === 'add') {
      next[o.target] = next[o.target].concat([{ id: mintId(), ...patchRowDefaults(o.target, o.values, next.personalInfo) }]);
    } else if (o.op === 'update') {
      next[o.target] = next[o.target].map(r => (r && r.id === o.raw.id) ? { ...r, ...o.values } : r);
    } else if (o.op === 'remove') {
      next[o.target] = next[o.target].filter(r => !(r && r.id === o.raw.id));
    }
    applied.push(o);
  });
  // The birth year follows an edited age, as it does on Personal Info: RMDs read
  // it, and it is how the app knows when a saved age is out of date.
  const setField = (f) => applied.some(o => o.op === 'set' && o.field === f);
  [['myAge', 'myBirthYear'], ['spouseAge', 'spouseBirthYear']].forEach(([age, born]) => {
    if (setField(age) && !setField(born) && next.personalInfo[age] > 0) {
      next.personalInfo[born] = new Date().getFullYear() - next.personalInfo[age];
    }
  });

  return { state: next, applied, skipped: verdict.ops.filter(o => !o.valid), ok: verdict.ok };
};

// One human sentence per operation, for the review panel. The reader approves
// this text, not the JSON — so it has to say what actually changes, including
// the old value, rather than restating the model's own description of it.
const describePlanPatch = (state, patch) => {
  const verdict = validatePlanPatch(state, patch);
  return verdict.ops.map(o => {
    const reason = isPlainObject(o.raw) && typeof o.raw.reason === 'string' ? o.raw.reason : null;
    if (!o.valid) return { ...o, summary: `Rejected: ${o.error}`, reason };
    if (o.op === 'set') {
      return { ...o, reason, summary: `${o.field}: ${JSON.stringify(o.before)} → ${JSON.stringify(o.after)}` };
    }
    const spec = PLAN_COLLECTIONS[o.target];
    if (o.op === 'add') {
      return { ...o, reason, summary: `Add ${spec.label} “${o.values.name}” (${Object.entries(o.values)
        .filter(([k]) => k !== 'name').map(([k, v]) => `${k} ${JSON.stringify(v)}`).join(', ')})` };
    }
    if (o.op === 'remove') {
      return { ...o, reason, summary: `Remove ${spec.label} “${o.row.name || o.raw.id}”` };
    }
    const changes = Object.entries(o.values)
      .map(([k, v]) => `${k}: ${JSON.stringify(o.row[k])} → ${JSON.stringify(v)}`)
      .join(', ');
    return { ...o, reason, summary: `${spec.label} “${o.row.name || o.raw.id}” — ${changes}` };
  });
};

  return {
    // ── Generic constants ─────────────────────────────────────────────────
    MAX_AGE, MAX_MODELED_AGE, BROKERAGE_COST_BASIS_ESTIMATE, MAX_ITERATIONS_FOR_TAX_CALC,
    MONTE_CARLO_TAX_ESTIMATE, SAVE_DEBOUNCE_MS,

    // ── Tax base year and inflation indexing ──────────────────────────────
    BASE_TAX_YEAR, indexTo,

    // ── Form 1040 current-year return ─────────────────────────────────────
    computeTaxReturn, marginalRateOn,
    PAY_PERIODS_PER_YEAR, payPeriodsElapsed, projectPayrollYearEnd,
    buildTaxSituation, compareTraditionalVsRoth, equalCostDeferral, projectedWithdrawalRate,
    projectedWithdrawalCost,
    detailedCurrentYearDecision, sameCurrentYearBasis, taxFieldsFromReturn, earnedIncomeByOwner,
    retirementMonthOf, retirementAgeForOwner, workedFractionOfYear, retiredFractionOfYear,
    planAtRetirementAge, streamsAtClaimAges, sandboxScenario,
    DEFAULT_PLAN_INFO, PLAN_SCHEMA_VERSION, normalizeSavedPlan,
    streamPartialYear,
    irmaaTierCeiling, irmaaTierOptions, IRMAA_FILL_SAFETY_MARGIN,
    SS_PROVISIONAL_THRESHOLDS, NIIT_THRESHOLDS, taxBreakpoints,
    marginalCostOfNextDollar, survivorTaxComparison, survivorSSLoss,
    PLAN_COLLECTIONS, PLAN_PATCH_FORBIDDEN, planPatchSchema,
    validatePlanPatch, applyPlanPatch, describePlanPatch,
    planShortfall, breakingPoint, survivableEdge, earliestSurvivingRetirementAge, STRESS_DIMENSIONS,
    scaleOwnContributions, addOwnContribution, accountsAtSavingsTarget,
    SAVINGS_FILL_ORDER, savingsBucketOf, employeeDollarsOf, savingsHeadroom,
    GUARDRAIL_DEFAULTS, guardrailRuleOfPlan, resolveSpendingRule, guardrailTargetRates, spendingWithdrawalOf,
    WITHDRAWAL_STRATEGIES, WITHDRAWAL_LED, withdrawalStrategyOf, strategyWithdrawal, rmdStrategyDivisor, vpwRate,
    withdrawalStrategySummary,
    fillSavingsToTarget, drainSavingsToTarget, savingsTargetPlan,
    splitBothContributors, BOTH_SPLIT_EMPLOYEE_SHARE,
    taxableGrowthFactor, breakEvenTaxRate, conversionFundingComparison,
    conversionFundingCost,
    betrFromNetReturn, betrSensitivity, presentValueOfTaxes,
    convertEverythingAnalysis, levelConversionToDrain, convertEverythingPI,
    qcdTaxSavings,
    rothConversionModeOf, rothConversionIsPlanned, rothConversionModeLabel,
    activeAdvancedSettings,
    conversionStagesOf, conversionStageAt, conversionStageIsEffective,
    irmaaAwareConversionStages,
    deferralDecision, convertWhileWorking, switchDeferrals,
    MEDICARE_ELIGIBILITY_AGE, irmaaLastFreeAge, irmaaChargedAtAge,
    withoutRothConversions, withRothConversionTarget,
    IRMAA_TIER_LOOKBACK_YEARS,
    routeK1, applyPartnerBasis, applyPassiveLossRules, computeScheduleD,
    qbiDeduction, safeHarborRequirement, computeScheduleA,
    applyItemizedBenefitCap, computeScheduleSE,
    saltCapSchedule, saltCapFor,
    QBI_THRESHOLD_2026, QBI_PHASEIN_RANGE_2026, QBI_DEDUCTION_RATE,
    QBI_MINIMUM_DEDUCTION, QBI_MINIMUM_QBI_REQUIRED,
    SALT_CAP_2026, SALT_PHASEOUT_START_2026, SALT_PHASEOUT_RATE, SALT_CAP_BASE,
    CHARITABLE_AGI_FLOOR_RATE, CHARITABLE_NONITEMIZER_LIMIT, CHARITABLE_CASH_AGI_LIMIT,
    ITEMIZED_BENEFIT_REDUCTION_FRACTION, MEDICAL_EXPENSE_AGI_FLOOR,
    CAPITAL_LOSS_ANNUAL_LIMIT, CAPITAL_LOSS_ANNUAL_LIMIT_MFS,
    SE_NET_EARNINGS_FACTOR, SE_TAX_SS_RATE, SE_TAX_MEDICARE_RATE,
    SAFE_HARBOR_CURRENT_YEAR_RATE, SAFE_HARBOR_PRIOR_YEAR_RATE,
    SAFE_HARBOR_PRIOR_YEAR_RATE_HIGH_AGI, SAFE_HARBOR_HIGH_AGI_THRESHOLD,
    UNDERPAYMENT_DE_MINIMIS,

    // ── Account type taxonomy ─────────────────────────────────────────────
    PRE_TAX_TYPES, ROTH_TYPES, BROKERAGE_TYPES, HSA_TYPES,
    isPreTaxAccount, isRothAccount, isBrokerageAccount, isHSAAccount,

    // ── Federal income tax ────────────────────────────────────────────────
    FEDERAL_TAX_BRACKETS_2026, STANDARD_DEDUCTION_2026,
    ADDITIONAL_STD_DEDUCTION_65_2026, SENIOR_DEDUCTION_AMOUNT,
    SENIOR_DEDUCTION_FIRST_YEAR, SENIOR_DEDUCTION_LAST_YEAR,
    SENIOR_DEDUCTION_PHASEOUT_RATE, SENIOR_DEDUCTION_PHASEOUT_START,
    seniorDeduction, getFederalDeduction,
    calculateFederalTax, federalTaxOnTaxableIncome,
    calculateSocialSecurityTaxableAmount,
    CAPITAL_GAINS_THRESHOLDS_2025, calculateCapitalGainsTax, calculateNIIT,

    // ── State income tax ──────────────────────────────────────────────────
    STATE_TAX_RATES, STATES_EXEMPT_RETIREMENT_INCOME,
    STATES_EXEMPT_ALL_RETIREMENT_DISTRIBUTIONS, STATES_THAT_TAX_SS,
    calculateStateTax,
    STATE_TAX_CONFIG, calculateStateTaxProgressive,
    resolveStateStdDeduction, applyStateBrackets,
    ALABAMA_TAX_BRACKETS, ALABAMA_PERSONAL_EXEMPTION,
    ALABAMA_OVER_65_RETIREMENT_EXCLUSION,
    getAlabamaStandardDeduction, calculateAlabamaTax,

    // ── Current Year tab ──────────────────────────────────────────────────
    payScheduleFrom, estimatedTaxDueDates, paystubLines, parsePaystub, paystubMedicareCheck, withPaystub,
    parseTaxDocument, TAX_FORMS, taxFormCheck, addPastTaxYear, FIRST_RETURN_YEAR, computeAlabamaForm40, alternativeMinimumTax,
    FEDERAL_TAX_BRACKETS_2025, STANDARD_DEDUCTION_2025, scheduleOneA, dependentCredit,
    currentYearIsEmpty, startNextTaxYear, switchTaxYear, currentYearSliceFor, ageInTaxYear,

    // ── FICA / payroll ────────────────────────────────────────────────────
    FICA_SS_RATE, FICA_SS_WAGE_BASE_2025, FICA_MEDICARE_RATE,
    FICA_ADDITIONAL_MEDICARE_RATE, FICA_ADDITIONAL_MEDICARE_THRESHOLD,
    calculateFICA,

    // ── Retirement accounts (RMD, Roth conversion windows) ────────────────
    RMD_FACTORS, calculateRMD, getRmdStartAge, rmdUsesJointTable, getDefaultRothConversionWindow,
    RMD_JOINT_FACTORS, RMD_JOINT_MIN_SPOUSE_AGE, getRmdJointFactor,
    QCD_ANNUAL_LIMIT, QCD_START_AGE,
    EARLY_WITHDRAWAL_PENALTY_RATE, EARLY_WITHDRAWAL_AGE, RULE_OF_55_AGE,
    PENALTY_EXEMPT_TYPES, RULE_OF_55_TYPES,
    earlyWithdrawalPenaltyFraction, earlyWithdrawalPenaltyShare,

    // ── Social Security ───────────────────────────────────────────────────
    SS_FULL_RETIREMENT_AGE, SS_FRA_PRE_1943, getFullRetirementAge,
    SS_EARNINGS_TEST_LIMIT_2025, SS_EARNINGS_TEST_FRA_LIMIT_2025,
    calculateSSBenefit, calculateSSEarningsTestReduction, inferPiaFromBenefit,
    calculateSpousalBenefit,
    mortalityQx, lifeExpectancyAt, sampleAgeAtDeath, MORTALITY_MIN_AGE,
    survivorOf, plannedLifespans, chanceAliveAt, householdChanceAliveAt,
    SS_SHORTFALL_PRESETS, ssPayableShare, planAssumptions,
    FEDERAL_TAX_BRACKETS_2027, STANDARD_DEDUCTION_2027, ADDITIONAL_STD_DEDUCTION_65_2027,
    CAPITAL_GAINS_THRESHOLDS_2027, IRMAA_THRESHOLDS_2027, ACA_FPL_2026, ACA_APPLICABLE_PCT_2027,
    PUBLISHED_FIGURES, publishedFor, bracketsFor, indexGrowth, CHAINED_CPI_GAP, REAL_WAGE_GROWTH,
    LATEST_PUBLISHED_TAX_YEAR, CONTRIBUTION_LIMITS_BY_YEAR, contributionLimitsFor,
    ANNUITY_PRICING, QLAC_PREMIUM_LIMIT_2026, QLAC_MAX_START_AGE, annuityPayoutRate, annuityFactor,
    annuityExclusionRatio, annuityPurchaseOf, annuityIsQLAC,
    HSA_NONQUALIFIED_PENALTY_RATE, HSA_PENALTY_END_AGE,
    computeAssetSale, section121Exclusion, remainingMortgageAt,
    SECTION_121_EXCLUSION_SINGLE, SECTION_121_EXCLUSION_JOINT,

    // ── Medicare / IRMAA / healthcare ─────────────────────────────────────
    IRMAA_THRESHOLDS_2025, MEDICARE_PART_B_STANDARD_2025,
    calculateIRMAA, calculateIRMAASurcharge, nextIRMAAThreshold,
    MEDICARE_PART_B_PREMIUM_2025, MEDICARE_PART_D_PREMIUM_2025,
    MEDICARE_SUPPLEMENT_PREMIUM_2025, MEDICARE_OOP_ANNUAL_2025,
    PRE_65_HEALTHCARE_ANNUAL_2025, MEDICAL_INFLATION_RATE,
    LTC_MONTHLY_ASSISTED_LIVING_2025, LTC_DEFAULT_DURATION_MONTHS,
    LTC_MONTHLY_HOME_CARE_2025, LTC_MONTHLY_NURSING_HOME_2025, LTC_STRESS_MONTHS, LTC_EPISODE_MODEL,
    ltcPlanFor, ltcCostFor, sampleLTCEpisode,
    ACA_FPL_2025, calculateACASubsidy,
    ACA_APPLICABLE_PCT_2026, ACA_BENCHMARK_PREMIUM_2026,
    getACAApplicablePercentage, calculateACAPremiumCredit,
    getSpendingPhaseMultiplier, scoreRothStrategy, afterTaxLegacyValue, rowAtOrLast,
    deflateProjections, realDeflator, REAL_DOLLAR_FIELDS, claimingComparison,
    sanitizePlanInputs, rothLayersFor, rothDrawFromLayers, rothUnseasonedTotal, ordinaryBracketRoom,
    ROTH_CONVERSION_SEASONING_YEARS,
    reindexSSForInflation, compareClaimingScenarios,
    conversionCostComponents, conversionCostAudit, topMarginalBracket,
    SEQUENCE_RISK_RETURNS, SEQUENCE_RISK_YEARS, sequenceRiskOverrides,
    earlyTaxBurden, balancedRothScore,
    calculateHealthcareExpenses, calculateRecurringExpenses,
    healthcareCostsModeled, HEALTHCARE_MODELS_UNPRICED,

    // ── Government pension estimator ──────────────────────────────────────
    GOV_PENSION_SYSTEMS, estimateGovernmentPension, estimateFersSupplement,
    projectHigh3, dietCola,

    // ── Historical sequences + main projection entry point ────────────────
    HISTORICAL_RETURNS, getHistoricalSequence, getValidStartYears,
    RETURN_MODEL_DEFAULTS, impliedStockWeight, blendVolatility, accountReturnModel,
    getPlanningHorizonYears,
    realReturn, inflateToAge, deflateToToday, coastFire,
    LIMIT_402G, LIMIT_415C, LIMIT_IRA, LIMIT_HSA_SELF, LIMIT_HSA_FAMILY,
    LIMIT_IRA_CATCHUP, LIMIT_HSA_CATCHUP_55,
    LIMIT_CATCHUP_50, LIMIT_CATCHUP_60_63,
    DEFERRAL_TYPES, IRA_TYPES, workplaceCatchUp, checkContributionLimits,
    streamColaYears, streamAmountAtAge, streamOwnerAge,
    SAVINGS_MULTIPLE_BY_AGE, savingsMultipleForAge, TYPICAL_DEFERRAL_RATE,
    TYPICAL_MATCH_RATE, SS_REPLACEMENT_RATE, SS_MAX_ANNUAL_AT_FRA,
    estimateRetirementSavings, estimateAnnualSocialSecurity,
    computeProjections,
  };
});
