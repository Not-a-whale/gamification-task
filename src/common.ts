export function toNumber(value: string | number | null): number {
    if (value === null) return 0;
    return typeof value === 'number' ? value : Number(value);
}

export function toNumberOrNull(value: string | number | null): number | null {
    if (value === null) return null;
    return typeof value === 'number' ? value : Number(value);
}