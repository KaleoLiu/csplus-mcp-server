# What DMAC needs before it generates

DMAC had no macro and no controls **on the one part where that was checked
(RL78/G13, `R5F1006A`)**, so it is switched on by writing the project
file directly: `SetFlag` True, the `R_DMAC*_Create` usage flags to 1, and a
`<DMA0>` settings block. This measures how little of that block is enough.

> ⚠️ **"DMAC has no controls" is a one-part measurement** (scoped 2026-08-17).
> The other seven families that carry DMAC were never asked; the file route was
> simply used on all of them because it worked. The sentence has since been
> repeated as a property of the peripheral in
> [rl78-peripherals-matrix.md](rl78-peripherals-matrix.md).
>
> It is the same generalisation that was wrong three times about what the G14
> could do, and `verify-peripherals-matrix.mjs` says so in its own header. Nothing
> here breaks if a control does exist somewhere — the file route works either way
> — but if you need to *configure* DMAC rather than switch it on, **check
> `csplus_peripheral_controls` on your part first** instead of assuming there is
> nothing to press.

| Family | Part | Settings written | Registers in `R_DMAC0_Create` | Builds |
|---|---|---|---|---|
| RL78/G13 | `R5F1006A` | operation only | 10 | yes |
| RL78/G13 | `R5F1006A` | operation, direction, size | 10 | yes |
| RL78/G13 | `R5F1006A` | everything but the addresses | 10 | yes |
| RL78/G13 (second stem) | `R5F1016A` | operation only | 10 | yes |
| RL78/G13 (second stem) | `R5F1016A` | operation, direction, size | 10 | yes |
| RL78/G13 (second stem) | `R5F1016A` | everything but the addresses | 10 | yes |
| RL78/G12 | `R5F10266` | operation only | 10 | yes |
| RL78/G12 | `R5F10266` | operation, direction, size | 10 | yes |
| RL78/G12 | `R5F10266` | everything but the addresses | 10 | yes |
| RL78/I1A | `R5F1076C` | operation only | 10 | yes |
| RL78/I1A | `R5F1076C` | operation, direction, size | 10 | yes |
| RL78/I1A | `R5F1076C` | everything but the addresses | 10 | yes |
| RL78/F12 | `R5F10968` | operation only | 0 | yes |
| RL78/F12 | `R5F10968` | operation, direction, size | 0 | yes |
| RL78/F12 | `R5F10968` | everything but the addresses | 0 | yes |
| RL78/G1A | `R5F10E8A` | operation only | 0 | yes |
| RL78/G1A | `R5F10E8A` | operation, direction, size | 0 | yes |
| RL78/G1A | `R5F10E8A` | everything but the addresses | 0 | yes |
| RL78/L12 | `R5F10RB8` | operation only | 0 | yes |
| RL78/L12 | `R5F10RB8` | operation, direction, size | 0 | yes |
| RL78/L12 | `R5F10RB8` | everything but the addresses | 0 | yes |
| RL78/G13A | `R5F140FK` | operation only | 10 | yes |
| RL78/G13A | `R5F140FK` | operation, direction, size | 10 | yes |
| RL78/G13A | `R5F140FK` | everything but the addresses | 10 | yes |

No addresses are written here on purpose. The GUI-made template carries
`SFRAddress = "ADCR - 0x000fff1e"` and `RAM_address = "0Xffed0"`, which are
values for one part; copying them to another would be accepted, would compile,
and would point the transfer somewhere else -- the same shape as a trigger-source
index meaning a different source on a different device.

So if the smallest variant generates a real driver, a tool can write it for any
family. If it does not, DMAC needs the caller to say where the transfer goes,
and the tool should ask rather than invent.

## What this settles, and what it does not

**Five of the eight families need only `Operation = used`.** On G13 (both
stems), G12, I1A and G13A, writing `SetFlag="True"`, the `R_DMAC*_Create` usage
flags to 1, and a one-setting `<DMA0>` block produces a full `R_DMAC0_Create`
and a project that builds. On a G13 the result is **line-for-line identical to a
GUI-made project**, apart from the `R_DMAC0_Create_UserInit()` hook:

    DRC0 = _80_DMA_OPERATION_ENABLE;
    DMAMK0 = 1U; DMAIF0 = 0U; DMAPR10 = 1U; DMAPR00 = 1U;
    DMC0 = _00_DMA_TRANSFER_DIR_SFR2RAM | _00_DMA_DATA_SIZE_8 | _00_DMA_TRIGGER_SOFTWARE;
    DSA0 = _1E_DMA0_SFR_ADDRESS; DRA0 = _FED0_DMA0_RAM_ADDRESS; DBC0 = _0000_DMA0_BYTE_COUNT;

So the addresses are not required to make it generate: the engine fills in its
own defaults. That matters for tool design, because copying an address between
parts is the trap this project keeps finding -- accepted, compiles, points
somewhere else.

> 🔴 **And then this page reports the engine doing exactly that as a safe
> outcome** (flagged 2026-08-17). `_1E_DMA0_SFR_ADDRESS` and
> `_FED0_DMA0_RAM_ADDRESS` are **one part's SFR and RAM addresses**. "The engine
> fills in its own defaults" is not a neutral fact — a default address is still
> an address, and it is the same class of value the paragraph above says must
> never be carried between parts.
>
> Nothing here checked what the other seven families' ten writes actually
> contain. **They were counted, not read.** Until someone reads them, treat a
> generated DMAC as configured-for-nothing: it enables the channel and points it
> at whatever the device library defaults to, which is a starting point and not a
> transfer you asked for.

**Three families stayed empty, and the reason was the words.** F12, G1A and L12
generated `r_cg_dmac.c` with all eight functions and an empty `R_DMAC0_Create`,
from a project state byte-identical in every respect that was checked:

    SetFlag=True   block present   R_DMAC0_Create InUse="1"   channels DMA0, DMA1

Ruled out by measurement on F12 at the time: the block being too small, the two
device-specific addresses, and `Operation` spelled `use` / `true` / `enable`.
All of that was the wrong question. Those parts do not use the key `Operation`
at all -- they name the same switch differently, and an unknown key is ignored
in silence rather than refused. Two GUI-made projects show it directly:

| | switch | direction | size |
|---|---|---|---|
| G13, G13A, G12, I1A | `Operation = used` | `Transfer_direction` | `Data_size` |
| RL78/L12 | `MODULE_USED = true` + `MODULE_UNUSE = false` | `TRANSFER_SFR_TO_RAM` | `TRANSFER_8_BITS` |
| RL78/G1A | `DMA_MODULE_USED = true` + `DMA_MODULE_UNUSE = false` | `DMA_TRANSFER_SFR_TO_RAM` | `DMA_TRANSFER_8_BITS` |

which is the divergence ADC already shows (`AD_convertion` against
`ADC_USED`+`ADC_UNUSED` against `ADC_UNUSE`), in a peripheral where nothing
reports the mismatch.

Measured with those vocabularies, all three generate:

| Family | Part | Vocabulary that worked | Registers in `R_DMAC0_Create` | Builds |
|---|---|---|---|---|
| RL78/F12 | `R5F10968` | `MODULE_USED` | 10 | yes |
| RL78/G1A | `R5F10E8A` | `DMA_MODULE_USED` | 10 | yes |
| RL78/L12 | `R5F10RB8` | `MODULE_USED` | 10 | yes |

Ten register writes, ~~the same ten~~ **the same *number* as** the `Operation` families produce, from the
**switch alone** -- no direction, no size, no addresses. So DMAC now generates on
all eight families that carry it.

> ⚠️ **"Ten" and "the same ten" are different claims, and only the count was
> measured** (corrected 2026-08-17). The identity rests entirely on the numbers
> matching — the writes themselves were never compared across families.
>
> That is the same reasoning the peripheral matrix already had to retract once:
> *"the count went up"* is not what *"the write landed"* means. And it matters
> more here than usual, because the writes contain **addresses**, which are
> exactly the values that differ per part (see above). Two families can produce
> ten writes each and not the same ten.
>
> Cheap to settle: diff the generated `R_DMAC0_Create` bodies across the eight.

Worth noting how F12 was settled, because it is the part of this that does not
generalise: G1A and L12 had GUI-made projects to read the vocabulary from, and
F12 did not -- its template leaves DMAC switched off. It was resolved by trying
the two vocabularies the other families revealed. A measurement on one part is
what suggested where to look on another; nothing about F12 itself predicted it.
