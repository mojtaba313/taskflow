const PALETTE = [
    "#6366f1", "#8b5cf6", "#ec4899", "#f43f5e",
    "#f59e0b", "#10b981", "#06b6d4", "#3b82f6",
    "#84cc16", "#f97316",
];

export function userColor(user: { id?: string | null; color?: string | null; name?: string | null }): string {
    if (user?.color) return user.color;
    const str = user?.id || user?.name || "";
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = str.charCodeAt(i) + ((hash << 5) - hash);
    }
    return PALETTE[Math.abs(hash) % PALETTE.length];
}