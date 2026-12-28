/**
 * @file Threshold colors for percentage badges.
 */

// Green at 80, orange at 60, and red below 60.
export function percentBadgeColor(pct: number): string {
  if (pct >= 80) {
    return '#48bb78'
  }
  if (pct >= 60) {
    return '#ed8936'
  }
  return '#f56565'
}
