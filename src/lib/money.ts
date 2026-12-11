import Decimal from 'decimal.js';

Decimal.set({
  precision: 20,
  rounding: Decimal.ROUND_HALF_UP,
});

export function toDecimal(value: Decimal.Value): Decimal {
  return new Decimal(value);
}

export function formatMoneyDb(value: Decimal.Value): string {
  return new Decimal(value).toFixed(2);
}

export function addSantims(basePrice: Decimal.Value, santimSuffix: number): string {
  if (!Number.isInteger(santimSuffix) || santimSuffix < 1 || santimSuffix > 999) {
    throw new Error('santimSuffix must be an integer between 1 and 999');
  }
  const base = new Decimal(basePrice);
  const delta = new Decimal(santimSuffix).div(100);
  return base.plus(delta).toFixed(2);
}

export function moneyEquals(a: Decimal.Value, b: Decimal.Value): boolean {
  return new Decimal(a).equals(new Decimal(b));
}

export function formatEtb(value: Decimal.Value): string {
  return `${new Decimal(value).toFixed(2)} ETB`;
}
