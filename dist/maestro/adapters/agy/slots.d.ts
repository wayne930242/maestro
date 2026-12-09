export declare const AGY_MAX_CHILDREN = 2;
export interface AgySlot {
    file: string;
    release(): void;
}
/**
 * Take a free slot, or refuse with the runs that hold them. A slot belongs to
 * the parent process that took it; one whose parent is gone is free again.
 */
export declare function acquireAgySlot(directory: string, run: string, options?: {
    max?: number;
    pid?: number;
}): AgySlot;
//# sourceMappingURL=slots.d.ts.map