# Code Generator verified to the point of execution

14 of 14 family stems carried a setting all the way through:
configured with the Code Generator, generated, compiled, and then run on the
simulator until the generated `R_ADC_Create` was reached.

No board is involved. ~~The simulator runs families that have no device folder
of their own -- RL78/F13 has none -- so hardware is not what limits this.~~

> 🔴 **The example is false: `RL78F13` does have a device folder** (checked
> 2026-08-17). `Plugins\CodePart\` holds ten of them — `RL78F12 RL78F13 RL78F14
> RL78F15 RL78G12 RL78G13 RL78G14 RL78G1A RL78I1A RL78L12` — which is exactly the
> set of families with first-generation Code Generator support, F13 included.
>
> The conclusion the example was supporting is still right, and stands on its own
> without it: **no board is involved.** All fourteen stems reached the generated
> `R_ADC_Create` on the simulator. Nothing here shows that a family *without* a
> device folder works, because none of the fourteen is such a family.

| Family | Part | In-use setting | Registers written | Resolution asked | In the code | Builds | Reached the driver |
|---|---|---|---|---|---|---|---|
| RL78/G13 | `R5F1006A` | `ADC.AD_convertion` | yes | 8-bit | 8-bit | yes | yes (`r_cg_adc.c#R_ADC_Create:56`) |
| RL78/G13 (second stem) | `R5F1016A` | `ADC.AD_convertion` | yes | 8-bit | 8-bit | yes | yes (`r_cg_adc.c#R_ADC_Create:56`) |
| RL78/G12 | `R5F10266` | `ADC.AD_convertion` | yes | 8-bit | 8-bit | yes | yes (`r_cg_adc.c#R_ADC_Create:56`) |
| RL78/G12 (second stem) | `R5F10366` | `ADC.AD_convertion` | yes | 8-bit | 8-bit | yes | yes (`r_cg_adc.c#R_ADC_Create:56`) |
| RL78/G14 | `R5F104AA` | `ADC.AD_convertion` | yes | 8-bit | 8-bit | yes | yes (`r_cg_adc.c#R_ADC_Create:56`) |
| RL78/I1A | `R5F1076C` | `ADC.AD_convertion` | yes | 8-bit | 8-bit | yes | yes (`r_cg_adc.c#R_ADC_Create:56`) |
| RL78/F12 | `R5F10968` | `ADC.ADC_UNUSE + ADC.ADC_USED` | yes | 8-bit | 8-bit | yes | yes (`r_cg_adc.c#R_ADC_Create:56`) |
| RL78/F13 | `R5F10A6A` | `ADC.ADC_UNUSED + ADC.ADC_USED` | yes | 8-bit | 8-bit | yes | yes (`r_cg_adc.c#R_ADC_Create:56`) |
| RL78/F13 (second stem) | `R5F10BAC` | `ADC.ADC_UNUSED + ADC.ADC_USED` | yes | 8-bit | 8-bit | yes | yes (`r_cg_adc.c#R_ADC_Create:56`) |
| RL78/G1A | `R5F10E8A` | `ADC.ADC_UNUSE + ADC.ADC_USED` | yes | 8-bit | 8-bit | yes | yes (`r_cg_adc.c#R_ADC_Create:56`) |
| RL78/F14 | `R5F10PAD` | `ADC.ADC_UNUSED + ADC.ADC_USED` | yes | 8-bit | 8-bit | yes | yes (`r_cg_adc.c#R_ADC_Create:56`) |
| RL78/L12 | `R5F10RB8` | `ADC.ADC_UNUSE + ADC.ADC_USED` | yes | 8-bit | 8-bit | yes | yes (`r_cg_adc.c#R_ADC_Create:56`) |
| RL78/F15 | `R5F113PG` | `ADC.ADC_UNUSED + ADC.ADC_USED` | yes | 8-bit | 8-bit | yes | yes (`r_cg_adc.c#R_ADC_Create:56`) |
| RL78/G13A | `R5F140FK` | `ADC.AD_convertion` | yes | 8-bit | 8-bit | yes | yes (`r_cg_adc.c#R_ADC_Create:56`) |

`Registers written` looks inside the generated `R_ADC_Create` for any register
write at all, rather than trusting that the file exists: enabling a peripheral
produces the files and registers them while leaving that function empty.

`In the code` is the stronger check. After asking for 8-bit conversion, the
driver is read for which resolution macro it actually references -- the header
defines both whatever is selected, so only a reference proves anything. A
10-bit reference here would mean the setting was stored and ignored, which is
the failure mode 1.2d exists for.

Which setting puts the ADC in use differs by family, which is why the column is
there. Assuming one shape is what made the first run of this report claim seven
families could not be configured.
