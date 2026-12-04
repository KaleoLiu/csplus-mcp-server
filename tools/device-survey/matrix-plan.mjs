/**
 * The parts the family matrix is measured on.
 *
 * One part per family, chosen for having the fullest peripheral set of its
 * stem -- a smaller part in the same family carries a subset, so a peripheral
 * missing here is missing from the family, not from this particular device.
 *
 * `verify-peripherals-matrix.mjs` still carries its own copy while a
 * measurement run is holding the file; it imports this one as soon as the run
 * releases it. Nothing else may keep a second copy -- the whole reason this
 * file exists is that a peripheral index means a different thing on each of
 * these parts (CLAUDE.md 1.2d), so two lists that drift apart produce results
 * that are individually plausible and jointly meaningless.
 */
export const FAMILIES = [
    ["R5F1006A", "RL78/G13"],
    ["R5F1016A", "RL78/G13 (second stem)"],
    ["R5F10266", "RL78/G12"],
    ["R5F10366", "RL78/G12 (second stem)"],
    ["R5F104AA", "RL78/G14"],
    ["R5F1076C", "RL78/I1A"],
    ["R5F10968", "RL78/F12"],
    ["R5F10A6A", "RL78/F13"],
    ["R5F10BAC", "RL78/F13 (second stem)"],
    ["R5F10E8A", "RL78/G1A"],
    ["R5F10PAD", "RL78/F14"],
    ["R5F10RB8", "RL78/L12"],
    ["R5F113PG", "RL78/F15"],
    ["R5F140FK", "RL78/G13A"],
];
