/** "2 days ago", in the reader's language. */
export function relativeTime(ms: number): string {
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  const steps: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ['second', 60],
    ['minute', 60],
    ['hour', 24],
    ['day', 30],
    ['month', 12],
    ['year', Infinity],
  ];
  let value = (ms - Date.now()) / 1000;
  for (const [unit, size] of steps) {
    if (Math.abs(value) < size) {
      return unit === 'second' ? 'just now' : rtf.format(Math.round(value), unit);
    }
    value /= size;
  }
  return '';
}
