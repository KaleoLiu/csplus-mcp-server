/**
 * Every family, every peripheral it carries, as far as an .abs.
 *
 * The earlier sweeps each answered something narrower: six peripherals across
 * fourteen families, then the five types nothing had ever touched, each on one
 * family. This is the whole matrix -- 165 module instances -- because "the G14
 * can do it" has been wrong about the other families three separate times.
 *
 * It drives the shipped tools rather than a private copy of their logic:
 * csplus_peripheral_controls to find the switch, csplus_set_peripheral_control
 * to press it. So a pass here is evidence about the tools a customer has, not
 * about this script.
 *
 * Nothing is guessed. Switches are found by the control's **label** ("Used",
 * "Out") or by a list item's **text** ("UART0", "Interval timer"), never by a
 * control name or an index -- both differ by part. PORT is rdbOut on a G14 and
 * rdoOut on an F12; DTC's Source = 26 is a different trigger on an R5F104PL
 * than on an R5F104AA.
 *
 * No hardware. Create, generate, build. No emulator, no debug session, no flash.
 *
 * Rows are appended to JSONL as they complete, so an interrupted run keeps
 * everything it had already measured.
 *
 *   node tools/device-survey/verify-peripherals-matrix.mjs [--hours N] [--out FILE]
 *                                                         [--only PART,PART]
 */
import { defaultHostProject } from "./host-project.mjs";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = pathToFileURL(join(HERE, "..", "..", "/")).href;
const HOST =
    process.env.HOST_PROJECT ??
    defaultHostProject();
const WORK = process.env.WORK_DIR ?? join(tmpdir(), "csplus-peripheral-matrix");

const argv = process.argv.slice(2);
const argOf = (flag, fallback) => {
    const i = argv.indexOf(flag);
    return i === -1 ? fallback : argv[i + 1];
};
const OUT = argOf("--out", join(WORK, "matrix.jsonl"));
const DEADLINE = Date.now() + Number(argOf("--hours", "8")) * 3600 * 1000;
const ONLY = (argOf("--only", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
/* Re-measure one cell without redoing its family. */
const ONLY_PERIPHERALS = (argOf("--peripherals", "") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const FAMILIES = [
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

/**
 * How each peripheral is put in use.
 *
 *   label      check the box or radio whose label reads this
 *   listAny    select this item in the first list that offers it -- the control
 *              is named differently per family and its position varies, but the
 *              item text does not
 *   settings   the route that needs no control; the ADC's halves are mutually
 *              exclusive, so a group is written in one call
 *   baseline   a bare project already generates it; there is nothing to press
 *   unresolved measured to have no macro, no controls and no settings block
 *
 * DAC is the one that needs a name: it carries two Used/Unused pairs, its own
 * and the ANO0 pin's, so the label alone cannot separate them.
 */
const SWITCH = {
    ADC: {
        settings: [
            { AD_convertion: "used" },
            { ADC_USED: "true", ADC_UNUSED: "false" },
            { ADC_USED: "true", ADC_UNUSE: "false" },
        ],
    },
    DTC: { settings: [{ "DTCD0.DTCChannel": "true" }] },
    ELC: { settings: [{ "ELSELR0.OPERATION": "used" }] },
    SERIAL: {
        listAny: ["UART0", "UART1", "UART2"],
        /* The detail list appears only once the mode has been chosen. */
        thenList: { contains: "detail", prefer: /transmit\/receive/i },
    },
    TAU: { listAny: ["Interval timer"] },
    IT: { label: "Used", needsSubClock: true },
    RTC: { label: "Used", needsSubClock: true },
    PCLBUZ: { label: "Used" },
    /*
     * Enabling LVD is not choosing what it does. Left as it comes, it sits in
     * reset-only mode, where detection really is an option byte and
     * R_LVD_Create is empty with its usage flag still on "2" -- which this table
     * recorded for fourteen parts and wrote up as a blind spot in the driver
     * column. It was not: two of the three modes write registers.
     *
     *     rdoRstOnly  (default)   R_LVD_Create   0 writes, InUse="2"
     *     rdoIntOnly              R_LVD_Create   4 writes, InUse="1"
     *     rdoRstInt               R_LVD_Create   4 writes, InUse="1"
     *
     * So press a mode as well, the same way Serial needs its detail selector.
     * The lesson is the one DMAC already taught: an empty _Create means nothing
     * was configured, and a story about why the peripheral cannot be seen is
     * worth less than pressing the next control.
     */
    LVD: {
        label: "Used",
        /* Interrupt-only first, then reset-and-interrupt; both write registers.
           The names diverge by family the way every other control here does --
           an F12 and an L12 spell the same three modes rdoSetInterruptMode /
           rdoSetResetMode / rdoSetResetAndInterruptMode. */
        thenControlAny: [
            "rdoIntOnly",
            "rdoSetInterruptMode",
            "rdoRstInt",
            "rdoSetResetAndInterruptMode",
        ],
    },
    PGA: { label: "Used" },
    LCD: { label: "Used" },
    COMP: { label: "Used" },
    PORT: { label: "Out" },
    /*
     * INTC's box is named three ways across the families -- chkINTPEna,
     * chkINTPEnabel (Renesas's own misspelling) and chkReqINTEna -- and its
     * label is the interrupt's name ("INTP0"), so neither addresses it alone.
     *
     * The previous rule, "the first unchecked box", found something everywhere
     * and the wrong thing on I1A: rdoRestart, which left the driver empty. A
     * fallback that always succeeds cannot report that it failed, which is the
     * same trap as picking CGC's clock monitor because its label reads "Used".
     */
    INTC: { controlAny: ["chkINTPEna", "chkINTPEnabel", "chkReqINTEna"] },
    DAC: { control: "rdoEnable" },
    CGC: { baseline: true },
    WDT: { baseline: true },
    /*
     * The one peripheral with nothing to press. It has no macro and no controls,
     * so csplus_enable_peripheral switches it in the project file instead and
     * picks the spelling of its switch by generating and looking -- which means
     * it must generate in the same call, unlike every other row here.
     */
    DMAC: { viaEnable: true },
};

const { loadConfig } = await import(`${REPO}dist/config/config.js`);
const config = loadConfig();

const tool = async (path, args) => {
    const mod = await import(`${REPO}dist/tools/${path}.js`);
    const result = await mod.createHandler(config)(args);
    const text = result.content.map((c) => c.text ?? "").join("\n");
    try {
        return { ok: !result.isError, payload: JSON.parse(text), text };
    } catch {
        return { ok: !result.isError, payload: null, text };
    }
};

const driversIn = (dir) =>
    readdirSync(dir).filter((f) => /^r_cg_\w+\.c$/i.test(f) && !/_user|main|systeminit/i.test(f));

const bodyOf = (code, fn) => {
    const at = code.indexOf(`${fn}(void)`);
    if (at < 0) return null;
    const open = code.indexOf("{", at);
    if (open < 0) return null;
    let depth = 0;
    for (let i = open; i < code.length; i++) {
        if (code[i] === "{") depth++;
        else if (code[i] === "}" && --depth === 0) return code.slice(open + 1, i);
    }
    return null;
};

/**
 * Only R_*_Create, and only in a driver a bare project does not already write.
 *
 * Both halves cost a wrong table to learn: crediting any driver let r_cg_cgc.c
 * pass five peripherals that had done nothing, and crediting any function let
 * R_SAU0_Set_SnoozeOn -- which writes a register whatever the configuration
 * says -- pass two more.
 */
const drivenNew = (dir, baseline) => {
    for (const f of driversIn(dir)) {
        if (baseline.has(f.toLowerCase())) continue;
        const code = readFileSync(join(dir, f), "utf8");
        for (const m of code.matchAll(/void\s+(R_\w+_Create)\(void\)/g)) {
            const body = bodyOf(code, m[1]);
            if (body && /^\s*\w+\s*(\.\w+|\[\d+\])?\s*(\|=|&=|=)[^=]/m.test(body)) {
                return `${f}#${m[1]}`;
            }
        }
    }
    return null;
};

const makeProject = async (dir, device) => {
    mkdirSync(dir, { recursive: true });
    const project = join(dir, `${device}.mtpj`);
    const created = await tool("project/csplus-create-project", {
        path: project,
        device,
        hostProject: HOST,
        compiler: "CC_RL",
        kind: "Application",
        withCodeGenerator: true,
    });
    return { project, attached: created.payload?.codeGenerator?.attached === true };
};

/** Find the control that switches this peripheral on, and press it. */
const pressSwitch = async (project, name, plan) => {
    const read = await tool("codegen/csplus-peripheral-controls", {
        projectPath: project,
        peripherals: [name],
    });
    if (!read.ok) return { error: read.text.split("\n")[0].slice(0, 150) };
    const entry = read.payload?.peripherals?.[0];
    if (!entry || entry.error) return { error: entry?.error ?? "no controls reported" };
    const controls = entry.controls ?? [];

    let target = null;
    let value = null;
    if (plan.listAny) {
        for (const wanted of plan.listAny) {
            target = controls.find((c) => c.kind === "list" && (c.items ?? []).includes(wanted));
            if (target) {
                value = wanted;
                break;
            }
        }
    } else if (plan.label) {
        target = controls.find(
            (c) => c.kind === "checkable" && (c.label ?? "").trim() === plan.label,
        );
        value = "true";
    } else if (plan.control) {
        target = controls.find((c) => c.name === plan.control);
        value = "true";
    } else if (plan.controlAny) {
        /* Named alternatives, not "whatever is unchecked": if none of these is
           present the row must say so rather than press something else. */
        for (const wanted of plan.controlAny) {
            target = controls.find((c) => c.kind === "checkable" && c.name === wanted);
            if (target) break;
        }
        value = "true";
    }

    if (!target) {
        return { error: `no control matched (${controls.length} controls offered)` };
    }

    /*
     * Try every candidate and keep the one that actually stored something.
     *
     * A control offering an item is not a control that will take it: on an F15,
     * three of SAU0's lists offer UART0, and setting the first reports success
     * while the project stays at four settings with the channel function still
     * "0". The index is not the channel number either -- index 2 is Channel0
     * there. So verify the write landed instead of trusting the first match,
     * the same way a written setting is checked against the engine.
     */
    /*
     * Only for listAny. Counting settings tells you a channel mode took, because
     * choosing one adds a whole block -- an F13's Serial goes from 39 to 74. It
     * says nothing about a radio on a peripheral whose block already exists:
     * PORT ships 130 settings either way, so "the count did not rise" read as
     * "the control did not take" and reported switch=none on a peripheral that
     * had been passing for three runs.
     */
    const candidates = plan.listAny
        ? controls.filter((c) => c.kind === "list" && (c.items ?? []).includes(value))
        : [target];
    /*
     * ...and a count is the wrong way to read "it changed". An I1A's Serial is a
     * UART, not an SAU: setting the channel generated an R_UART0_Create full of
     * register writes that built, while the count stayed put -- so both
     * candidates were thrown away, the row said switch=none, and the detail pass
     * below never ran. A value that differs is what "the write landed" means; the
     * count rising is only one of the ways that shows.
     */
    const verifyByDiff = Boolean(plan.listAny);
    const settingsMap = async () => {
        const r = await tool("codegen/csplus-peripheral-settings", {
            projectPath: project,
            peripheral: name,
        });
        return r.payload?.settings ?? {};
    };
    const differs = (before, after) => {
        for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
            if (before[key] !== after[key]) return true;
        }
        return false;
    };
    const baseline = verifyByDiff ? await settingsMap() : {};
    let set = null;
    let unverified = null;
    let unverifiedNote = null;
    for (const candidate of candidates) {
        const attempt = await tool("codegen/csplus-set-peripheral-control", {
            projectPath: project,
            peripheral: name,
            controls: [
                { macro: candidate.macro, control: candidate.name, index: candidate.index, value },
            ],
        });
        if (!attempt.ok) continue;
        if (!verifyByDiff || differs(baseline, await settingsMap())) {
            set = attempt;
            target = candidate;
            break;
        }
        /* It reported success and nothing observable moved. Keep it as a
           fallback rather than discarding it: a peripheral whose settings this
           query cannot see is still better switched than left alone, and the row
           has to say which of the two happened. */
        if (!unverified && (attempt.payload?.applied ?? []).length) {
            unverified = { attempt, candidate };
        }
    }
    if (!set && unverified) {
        set = unverified.attempt;
        target = unverified.candidate;
        unverifiedNote = `set but not observable in ${name}'s stored settings`;
    }
    if (!set) {
        return { error: `no control took ${value} (${candidates.length} offered it)` };
    }

    /*
     * A second pass, because some lists do not exist until another is chosen.
     * Serial's detail selector is empty until the channel has a mode: read it
     * before and it offers nothing, read it after and it offers "Receive
     * function", "Transmit function", "Transmit/receive function". Leaving it
     * alone is what generated references to SSC0 and R_UARTF0_Create_UserInit,
     * symbols nothing defines, so the project did not compile. Setting it takes
     * an F13's Serial from 39 stored settings to the 74 a GUI-made project has,
     * and it builds.
     */
    let alsoSet = null;
    if (plan.thenList) {
        const again = await tool("codegen/csplus-peripheral-controls", {
            projectPath: project,
            peripherals: [name],
        });
        const follow = (again.payload?.peripherals?.[0]?.controls ?? []).find(
            (c) =>
                c.kind === "list" &&
                c.name.toLowerCase().includes(plan.thenList.contains) &&
                c.index === target.index &&
                (c.items ?? []).length > 0,
        );
        if (follow) {
            const pick =
                follow.items.find((i) => plan.thenList.prefer.test(i)) ??
                follow.items[follow.items.length - 1];
            const set2 = await tool("codegen/csplus-set-peripheral-control", {
                projectPath: project,
                peripheral: name,
                controls: [
                    { macro: follow.macro, control: follow.name, index: follow.index, value: pick },
                ],
            });
            if (set2.ok) alsoSet = `${follow.name}[${follow.index}] = ${pick}`;
        }
    }

    /*
     * The same second pass for a radio rather than a list. Switching a
     * peripheral on and choosing what it does are two presses, and LVD is the
     * one where skipping the second looks like a working row: the project
     * builds, and only the empty R_LVD_Create says the mode was never chosen.
     * Named alternatives, not "whatever is unchecked" -- pressing an arbitrary
     * radio is how CGC's clock monitor and INTC's timer-restart got selected
     * before.
     */
    if (plan.thenControlAny) {
        const again = await tool("codegen/csplus-peripheral-controls", {
            projectPath: project,
            peripherals: [name],
        });
        const controls = again.payload?.peripherals?.[0]?.controls ?? [];
        for (const wanted of plan.thenControlAny) {
            const mode = controls.find((c) => c.kind === "checkable" && c.name === wanted);
            if (!mode) continue;
            const set2 = await tool("codegen/csplus-set-peripheral-control", {
                projectPath: project,
                peripheral: name,
                controls: [
                    { macro: mode.macro, control: mode.name, index: mode.index, value: "true" },
                ],
            });
            if (set2.ok) {
                alsoSet = `${mode.name}[${mode.index}] = true`;
                break;
            }
        }
    }

    return {
        switchedBy:
            `${target.macro}.${target.name}[${target.index}] = ${value}` +
            (alsoSet ? ` + ${alsoSet}` : ""),
        applied: set.payload?.applied ?? [],
        note: unverifiedNote,
    };
};

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const say = (line) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${line}`);

const rows = [];
const record = (row) => {
    rows.push(row);
    appendFileSync(OUT, `${JSON.stringify(row)}\n`, "utf8");
};

outer: for (const [device, family] of FAMILIES) {
    if (ONLY.length && !ONLY.includes(device)) continue;
    say(`=== ${family}  ${device}`);

    const baseDir = join(WORK, device, "_base");
    const base = await makeProject(baseDir, device);
    if (!base.attached) {
        say("  no Code Generator; skipping");
        continue;
    }
    await tool("codegen/csplus-generate-code", { projectPath: base.project });
    const baseline = new Set(driversIn(baseDir).map((f) => f.toLowerCase()));

    const listed = await tool("codegen/csplus-peripheral-settings", { projectPath: base.project });
    const carried = (listed.payload?.peripherals ?? []).map((p) => String(p.name));
    say(`  carries ${carried.length}: ${carried.join(" ")}`);

    for (const name of carried) {
        if (ONLY_PERIPHERALS.length && !ONLY_PERIPHERALS.includes(name)) continue;
        if (Date.now() > DEADLINE) {
            say("deadline reached; stopping cleanly");
            break outer;
        }
        const plan = SWITCH[name.toUpperCase()];
        const row = {
            family,
            device,
            peripheral: name,
            switchedBy: null,
            driver: null,
            builds: false,
            note: null,
        };

        if (!plan) {
            row.note = "no switch identified for this peripheral type";
            record(row);
            say(`  ${name}: unknown type -- not attempted`);
            continue;
        }
        if (plan.unresolved || plan.baseline) {
            row.note = plan.unresolved
                ? `unresolved: ${plan.unresolved}`
                : "generated by a bare project; nothing to switch on";
            record(row);
            say(`  ${name}: ${plan.unresolved ? "unresolved" : "baseline"}`);
            continue;
        }

        try {
            const dir = join(WORK, device, name);
            const { project, attached } = await makeProject(dir, device);
            if (!attached) {
                row.note = "code generator not attached";
                record(row);
                continue;
            }

            /*
             * Do not generate here. Enabling with generation on writes a driver
             * for a peripheral nothing has configured yet -- every Serial mode
             * at once -- and configuring afterwards does not undo it: measured,
             * an F13 that builds when generation is deferred fails with SSC0
             * undefined when it is not. Configure first, generate once.
             */
            const enabled = await tool("codegen/csplus-enable-peripheral", {
                projectPath: project,
                peripherals: [name],
                // ...except DMAC, whose switch cannot be chosen without seeing
                // what generation produced. The tool refuses generate:false for
                // it rather than writing whichever spelling is most often right.
                generate: plan.viaEnable ? undefined : false,
            });
            if (!enabled.ok) {
                row.note = `enable failed: ${enabled.text.split("\n")[0].slice(0, 150)}`;
                record(row);
                say(`  ${name}: enable FAILED`);
                continue;
            }
            if (plan.viaEnable) {
                /* Nothing to press: the enable call is the whole switch. */
                /* Plain angle brackets: this lands inside a Markdown code span,
                   where entities are not decoded, so `&lt;` would print as
                   itself. Four runs shipped it that way. */
                row.switchedBy = enabled.payload?.dmac?.vocabulary
                    ? `<DMA0> ${enabled.payload.dmac.vocabulary}`
                    : null;
                if (!row.switchedBy) {
                    row.note = enabled.payload?.dmac?.why ?? "the enable call reported no switch";
                }
            }

            /*
             * IT and RTC run from the sub-clock, and CS+ defaults their clock to
             * fSUB while leaving the oscillator stopped -- it then generates
             * OSMC = _00_CGC_RTC_CLK_FSUB against a header of its own making
             * that defines only _NO and _FIL. Nothing warns; the link fails.
             */
            if (plan.needsSubClock) {
                await tool("codegen/csplus-set-peripheral-config", {
                    projectPath: project,
                    settings: { "CGC.SubClock": "used" },
                });
                await tool("codegen/csplus-set-peripheral-control", {
                    projectPath: project,
                    peripheral: "CGC",
                    controls: [{ control: "cmbRTCclock", value: "15 (fIL)" }],
                });
            }

            if (plan.viaEnable) {
                /* Already switched and already generated by the enable call. */
            } else if (plan.settings) {
                for (const group of plan.settings) {
                    const settings = Object.fromEntries(
                        Object.entries(group).map(([k, v]) => [`${name}.${k}`, v]),
                    );
                    const set = await tool("codegen/csplus-set-peripheral-config", {
                        projectPath: project,
                        settings,
                    });
                    if (set.ok && !/did not accept/i.test(set.text)) {
                        row.switchedBy = Object.entries(group)
                            .map(([k, v]) => `${k} = ${v}`)
                            .join(" + ");
                        break;
                    }
                }
                if (!row.switchedBy) row.note = "no setting group was accepted";
            } else {
                const pressed = await pressSwitch(project, name, plan);
                row.switchedBy = pressed.switchedBy ?? null;
                if (pressed.error ?? pressed.note) row.note = pressed.error ?? pressed.note;
            }

            if (!plan.viaEnable) {
                await tool("codegen/csplus-generate-code", { projectPath: project });
            }
            row.driver = drivenNew(dir, baseline);

            const build = await tool("build/csplus-build", { projectPath: project });
            /* Never from the build's verdict -- CS+ exits 0 either way. §1.1 */
            row.builds = existsSync(join(dir, "DefaultBuild", `${device}.abs`));
            if (!row.builds) {
                const diag = build.text.split("--- Diagnostics ---")[1] ?? build.text;
                row.buildErrors = diag
                    .split("\n")
                    .map((l) => l.trim())
                    .filter((l) => /error/i.test(l))
                    .slice(0, 3);
            }
            say(
                `  ${name}: switch=${row.switchedBy ?? "none"} driver=${row.driver ? "yes" : "no"} ` +
                    `builds=${row.builds}${row.buildErrors ? ` -- ${row.buildErrors[0]}` : ""}`,
            );
        } catch (err) {
            row.note = err instanceof Error ? err.message.slice(0, 160) : String(err);
            say(`  ${name}: threw -- ${row.note}`);
        }
        record(row);
    }
}

const attempted = rows.filter(
    (r) => !/^unresolved|bare project/.test(r.note ?? "") && r.peripheral,
);
const passed = attempted.filter((r) => r.driver && r.builds);
console.log("# Every family, every peripheral it carries\n");
console.log(
    `${passed.length} of ${attempted.length} attempted family/peripheral pairs were switched on\n` +
        "with no GUI, generated a driver whose `R_*_Create` writes registers, and compiled.\n",
);
const noDriver = attempted.filter((r) => !r.driver && r.builds && r.switchedBy);
if (noDriver.length) {
    const kinds = [...new Set(noDriver.map((r) => r.peripheral))];
    console.log(
        `The remaining ${noDriver.length} are ${kinds.length === 1 ? `all ${kinds[0]}` : kinds.join(", ")}, ` +
            `switched on and building but writing no\n` +
            "`R_*_Create` -- which for an option byte rather than a register block is a blind\n" +
            "spot in this table's driver column, not a limit of the engine. csplus_option_bytes\n" +
            "is where that setting is visible.\n",
    );
}
console.log(
    "Switches were found through csplus_peripheral_controls and pressed through\n" +
        "csplus_set_peripheral_control -- the shipped tools, not a private copy. An index is\n" +
        "never used: it means a different thing on a different part (CLAUDE.md 1.2d).\n" +
        "\n" +
        "Control *names* are used, and the Switched-on-by column shows which. Matching on\n" +
        "label alone is not enough where a peripheral carries two identical-looking pairs --\n" +
        "DAC has its own Used/Unused and the ANO0 pin's, so pressing by label would press the\n" +
        "pin's. Where a name is used it is tried in each of the spellings the families use\n" +
        "(INTC's box is chkINTPEna, chkINTPEnabel and chkReqINTEna across the range), which is\n" +
        "why the SWITCH table lists alternatives rather than one string.\n" +
        "\n" +
        "DMAC is the exception: csplus_enable_peripheral writes its switch into the project\n" +
        "file instead. It had no macro and no controls on the one part where that was checked\n" +
        "(G13, R5F1006A); the other seven were never asked, because the file route worked. So\n" +
        "read that as how DMAC is switched on here, not as a property of the peripheral --\n" +
        "if you need to configure it rather than enable it, read the controls on your part.\n",
);
console.log("| Family | Part | Peripheral | Switched on by | Driver | Builds |");
console.log("|---|---|---|---|---|---|");
for (const r of rows) {
    const via = r.switchedBy ? `\`${r.switchedBy}\`` : `*${r.note ?? "none"}*`;
    const drv = r.driver ? "yes" : r.switchedBy ? "no" : "--";
    const bld = r.switchedBy ? (r.builds ? "yes" : `no -- \`${(r.buildErrors ?? ["?"])[0]}\``) : "--";
    console.log(`| ${r.family} | \`${r.device}\` | ${r.peripheral} | ${via} | ${drv} | ${bld} |`);
}

/*
 * Printed by the run rather than kept by hand, because this file is overwritten
 * every time and the correction below is the part least worth losing.
 */
console.log(`
## What an earlier version of this file got wrong

It recorded six cells -- Serial on F12, F13, F13's second stem and F14, plus
INTC and Serial on F15 -- as defects in the CS+ generator, and said they were
worth reporting to Renesas. **They were ours.** Generation was running before
the configuration was complete: the F-series UART carries a second selector that
only exists once a channel has a mode, and generating with it unset emits
references to \`SSC0\` and \`R_UARTF0_Create_UserInit\`, symbols nothing defines.
Setting it first, all six compile.

What settled it was GUI-made F13/F12/I1A/F15 projects, which produce correct
code from the same generator. Nothing in the run itself distinguished "the tool
did it wrong" from "the vendor did it wrong" -- and the second is much the more
comfortable of the two to reach for.

A second one, in the harness rather than the tool: this table judged whether a
write had landed by whether the peripheral's *setting count* had risen. It does
not rise on an I1A's Serial, which is a UART rather than an SAU -- so a write
that generated a working driver was thrown away, the row read \`switch=none\`,
and the second configuration pass never ran. Counting is one of the ways a write
shows, not what a write means; it compares the values now.

A third, and it stood the longest: **LVD read \`driver: no\` on all fourteen
families**, and that was written up as a limitation of the *column* -- on RL78 the
voltage detector in reset mode is configured by an option byte, so there is
nothing for \`R_LVD_Create\` to write. The option-byte measurement was real
(\`FF FF EF 04\` -> \`FF FF F8 04\`). The inference from it was not.

LVD has three modes, and pressing \`rdoEnable\` alone leaves it in the first:

    rdoRstOnly (default)   R_LVD_Create   0 writes, InUse="2"
    rdoIntOnly             R_LVD_Create   4 writes, InUse="1"
    rdoRstInt              R_LVD_Create   4 writes, InUse="1"

So the empty \`Create\` was **half a configuration**, not a peripheral with nothing
to configure -- the same shape as Serial's second selector above. Pressing a mode
as well moved all fourteen cells to \`driver: yes\` in one run, with no other
change. The tell had been sitting in the generated file the whole time:
\`R_LVD_InterruptMode_Start\` writing \`LVIIF\` and \`LVIMK\`. **A peripheral with
"nothing for Create to write" does not ship an interrupt-mode starter.**

Three corrections, one shape: an empty or absent result was explained rather than
pressed on. Twice the explanation blamed the vendor, once it blamed the
measurement -- and all three times the next control was the answer.`);
