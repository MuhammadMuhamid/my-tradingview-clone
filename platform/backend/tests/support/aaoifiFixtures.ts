/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * SYNTHETIC AAOIFI SS 21 fact fixtures (R20-08). "Fixture Co" is not a real
 * company; no figure or citation here is research or a classification.
 */
export const FIXTURE_STOCK = "instrument:v1:NASDAQ:stock:FIXT:USD:USD:cash";
const STOCK = FIXTURE_STOCK;
const cite = [{ url: "https://example.test/fixture-annual-report", title: "Fixture Co annual report (SYNTHETIC)" }];

/** A synthetic company that meets every condition: the ONLY way to ELIGIBLE (cited §3/19 market values). */
export function cleanFacts(overrides: (f: Record<string, any>) => void = () => {}): unknown {
  const f: Record<string, any> = {
    schema: "TS_EQUITY_FACTS_V1",
    security: { instrumentId: STOCK, issuerName: "Fixture Co (SYNTHETIC)", ticker: "FIXT" },
    activities: {
      principalActivities: "Fixture software licensing (synthetic)",
      namedProhibitedActivity: "none", memorandumProhibitedObjective: "no",
      otherPotentiallyImpermissibleActivity: "no", goldSilverCurrencyDealing: "no", sources: cite,
    },
    financials: {
      currency: "USD", unit: "millions", balanceSheetDate: "2026-06-30", statementKind: "audited_annual",
      incomePeriodStart: "2025-07-01", incomePeriodEnd: "2026-06-30",
      interestBearingDebt: "100", interestBearingDeposits: "50", totalIncome: "1000", prohibitedIncome: "20",
      interestIncome: "15", totalAssets: "2000", cashAndEquivalents: "300", receivables: "200",
      sharesOutstanding: "1000000000", sources: cite,
    },
    marketCap: { amount: "1000", currency: "USD", unit: "millions", asOf: "2026-06-30", sources: cite },
    tangibleAssetsMarketValue: { tangibleAssets: "1500", totalAssets: "2400", currency: "USD", unit: "millions",
      asOf: "2026-06-30", sources: cite },
  };
  overrides(f);
  return f;
}
