/**
 * Verify the whole chain on every family the Code Generator supports, without
 * needing a board for any of them.
 *
 *     node tools/device-survey/verify-codegen.mjs [--out report.md]
 *
 * Per family: create a project with Code Generator, turn the ADC on, set it to
 * actually be in use, generate, build, then run it on the simulator with a
 * breakpoint on the generated R_ADC_Create.
 *
 * The breakpoint is the point of the exercise. Generation, compilation and
 * execution are three separate claims, and this project has repeatedly found the
 * earlier ones true while a later one was not -- files that existed and compiled
 * while the driver was empty, a configuration reported as attached that was never
 * written. Reaching R_ADC_Create means the generated startup path ran on the
 * simulated part, which is the only one of the three that cannot be faked by
 * something merely not erroring.
 *
 * The simulator turns out to cover families with no device folder of their own
 * (RL78/F13 has none and runs), so a board is not needed to answer this.
 */
import { defaultHostProject } from "./host-project.mjs";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = pathToFileURL(join(HERE, "..", "..", "/")).href;
const HOST =
    process.env.HOST_PROJECT ??
    defaultHostProject();

const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const outPath = outIndex === -1 ? null : args[outIndex + 1];

/**
 * One part per family the Code Generator plug-in covers, as measured by the
 * device survey. Two stems each for G13 and G12, because a family can span more
 * than one part-number stem and the stems are what CS+ groups by.
 */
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

const { loadConfig } = await import(`${REPO}dist/config/config.js`);
const config = loadConfig();

async function tool(path, toolArgs) {
    const mod = await import(`${REPO}dist/tools/${path}.js`);
    const result = await mod.createHandler(config)(toolArgs);
    const text = result.content.map((c) => c.text ?? "").join("\n");
    try {
        return { ok: !result.isError, payload: JSON.parse(text), text };
    } catch {
        return { ok: !result.isError, payload: null, text };
    }
}

const WORK = join(tmpdir(), `csplus-verify-codegen-${process.pid}`);
mkdirSync(WORK, { recursive: true });

const rows = [];
let index = 0;

for (const [device, family] of FAMILIES) {
    index += 1;
    process.stderr.write(`[${index}/${FAMILIES.length}] ${family.padEnd(24)} ${device} ... `);

    const dir = join(WORK, device);
    mkdirSync(dir, { recursive: true });
    const project = join(dir, `${device}.mtpj`);
    const row = {
        device,
        family,
        codegen: false,
        configured: false,
        built: false,
        ran: false,
        at: null,
        setting: null,
        resolutionSet: false,
        resolutionSetting: null,
        resolutionInCode: null,
    };

    try {
        const created = await tool("project/csplus-create-project", {
            path: project,
            device,
            hostProject: HOST,
            compiler: "CC_RL",
            kind: "Application",
            withCodeGenerator: true,
        });
        row.codegen = created.payload?.codeGenerator?.attached === true;
        if (!row.codegen) throw new Error("no Code Generator");

        await tool("codegen/csplus-enable-peripheral", {
            projectPath: project,
            peripherals: ["ADC"],
        });

        /**
         * Put the ADC in use -- enabling alone leaves R_ADC_Create empty.
         *
         * Which setting does that is family-specific and has to be discovered.
         * RL78/G14 has AD_convertion = "used"/"unused"; RL78/F13 has no such
         * setting at all and instead carries ADC_USED and ADC_UNUSED as separate
         * booleans. Assuming the first shape silently did nothing on seven of
         * fourteen families, and the failure looked exactly like the family not
         * supporting configuration.
         */
        const settings = await tool("codegen/csplus-peripheral-settings", {
            projectPath: project,
            peripheral: "ADC",
        });
        const adc =
            settings.payload?.peripherals?.find?.((p) => /^ADC$/i.test(p.name)) ??
            settings.payload;
        const keys = Object.keys(adc?.settings ?? {});

        /**
         * Two shapes, and the second is a mutually exclusive pair whose second
         * half is spelled differently per family: ADC_UNUSED on RL78/F13, and
         * ADC_UNUSE -- no D -- on RL78/L12. They behave as radio buttons, so
         * setting only ADC_USED leaves the engine holding false and reporting
         * nothing about it.
         *
         * Matching the name by shape rather than by a list of spellings is the
         * point. Three separate runs of this report were wrong because a literal
         * was assumed: first AD_convertion everywhere, then ADC_UNUSED
         * everywhere, then the pair being optional.
         */
        let wanted = null;
        if (keys.includes("AD_convertion")) {
            wanted = { "ADC.AD_convertion": "used" };
        } else if (keys.includes("ADC_USED")) {
            wanted = {};
            const off = keys.find((k) => /^ADC_UNUSED?$/.test(k));
            if (off) wanted[`ADC.${off}`] = "false";
            wanted["ADC.ADC_USED"] = "true";
        }
        if (!wanted) throw new Error(`no in-use setting among ${keys.length} ADC settings`);

        const applied = await tool("codegen/csplus-set-peripheral-config", {
            projectPath: project,
            settings: wanted,
        });
        /* Checking this is the whole lesson from the first run. */
        if (!applied.ok) {
            throw new Error(`set refused: ${applied.text.split("\n")[0].slice(0, 60)}`);
        }
        row.setting = Object.keys(wanted).join(" + ");

        /**
         * Then change a value, so the chain proves more than "something was
         * generated".
         *
         * Resolution is the right one to pick: it has a visible consequence in
         * the driver, and it is the setting §1.2d was written about -- ask an
         * RL78/G14 for 12-bit and the engine takes it and configures something
         * else. Asking for 8-bit and finding the 8-bit macro referenced is the
         * difference between the setting reaching the code and merely being
         * stored.
         *
         * Spelled per family, like the in-use control: an enum on some, a pair of
         * booleans on others.
         */
        let resolution = null;
        if (keys.includes("Resolution")) {
            resolution = { "ADC.Resolution": "8bit" };
        } else {
            const on = keys.find((k) => /RESOLUTION_8BIT$/.test(k));
            const off = keys.find((k) => /RESOLUTION_10BIT$/.test(k));
            if (on) {
                resolution = {};
                if (off) resolution[`ADC.${off}`] = "false";
                resolution[`ADC.${on}`] = "true";
            }
        }
        if (resolution) {
            const r = await tool("codegen/csplus-set-peripheral-config", {
                projectPath: project,
                settings: resolution,
            });
            row.resolutionSet = r.ok;
            row.resolutionSetting = Object.keys(resolution).join(" + ");
        }

        await tool("codegen/csplus-generate-code", { projectPath: project });

        /* Any register write at all, rather than one family's name for the ADC
           clock enable: the point is that R_ADC_Create stopped being empty. */
        const driver = join(dir, "r_cg_adc.c");
        const create = existsSync(driver)
            ? (readFileSync(driver, "utf8").match(/void R_ADC_Create\(void\)[\s\S]*?\n}/) ?? [""])[0]
            : "";
        row.configured = /^\s*\w+\s*(\||&)?=\s*[^;]+;/m.test(
            create.replace(/R_ADC_Create_UserInit\(\);/, ""),
        );

        /**
         * Did the 8-bit choice reach the code?
         *
         * Judged on the driver *referencing* an 8-bit macro, not on the header
         * defining one -- the header defines both resolutions whatever is
         * selected, so grepping the pair would pass for either answer. A 10-bit
         * reference alongside it would mean the setting was stored and ignored,
         * which is the failure this is looking for.
         */
        if (row.resolutionSet) {
            const body = existsSync(driver) ? readFileSync(driver, "utf8") : "";
            const uses8 = /\b\w*_8BIT\b/.test(body);
            const uses10 = /\b\w*_10BIT\b/.test(body);
            row.resolutionInCode = uses8 && !uses10 ? "8-bit" : uses10 ? "10-bit (ignored)" : "not written";
        }

        await tool("build/csplus-build", { projectPath: project });
        /* CS+ exits 0 whatever happens, so the artifact is the verdict. */
        row.built = existsSync(join(dir, "DefaultBuild", `${device}.abs`));
        if (!row.built) throw new Error("no artifact");

        const started = await tool("debug/csplus-debug-start", {
            projectPath: project,
            debugTool: "Simulator",
            download: true,
        });
        if (!started.ok) throw new Error("simulator refused");

        await tool("debug/csplus-breakpoint", { action: "clear" });
        await tool("debug/csplus-action-log", { action: "clear" });
        await tool("debug/csplus-breakpoint", { action: "set", address: "R_ADC_Create" });
        await tool("debug/csplus-debug-control", { action: "run", waitForBreak: false });

        /**
         * Poll for the halt rather than sleeping a fixed time.
         *
         * A fixed wait is not a test of anything: it asserts that the target
         * reaches the breakpoint within that many seconds, which is a claim about
         * this machine's load rather than about the generated code. Two runs
         * passing at 3s did not make 3s correct -- CS+ has taken 40s just to open
         * on this machine today.
         *
         * `run` with waitForBreak is deliberately not used: an expiring wait
         * tears down the connection, which on real hardware costs a physical
         * replug. Polling the status is the safe shape and works the same on the
         * simulator.
         */
        const deadline = Date.now() + 30_000;
        let status = null;
        while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 500));
            status = await tool("debug/csplus-debug-status", {});
            if (status.payload?.running === false) break;
        }
        row.ran = status?.payload?.running === false;
        if (row.ran) {
            const where = await tool("debug/csplus-backtrace", {});
            const top = where.payload?.frames?.[0];
            row.at = top ? `${top.file}#${top.function}:${top.line}` : null;
        }
        await tool("debug/csplus-debug-stop", {});
    } catch (err) {
        row.error = err instanceof Error ? err.message : String(err);
    }

    rows.push(row);
    process.stderr.write(
        `${row.codegen ? "CG" : "--"} ${row.configured ? "cfg" : "---"} ` +
            `${row.built ? "build" : "-----"} ${row.ran ? `RAN ${row.at ?? ""}` : "did not run"}\n`,
    );
}

rmSync(WORK, { recursive: true, force: true });

const passed = rows.filter((r) => r.codegen && r.configured && r.built && r.ran);
const lines = [
    "# Code Generator verified to the point of execution",
    "",
    `${passed.length} of ${rows.length} family stems carried a setting all the way through:`,
    "configured with the Code Generator, generated, compiled, and then run on the",
    "simulator until the generated `R_ADC_Create` was reached.",
    "",
    "No board is involved. The simulator runs families that have no device folder",
    "of their own -- RL78/F13 has none -- so hardware is not what limits this.",
    "",
    "| Family | Part | In-use setting | Registers written | Resolution asked | In the code | Builds | Reached the driver |",
    "|---|---|---|---|---|---|---|---|",
];
for (const r of rows) {
    lines.push(
        `| ${r.family} | \`${r.device}\` | ` +
            `${r.setting ? `\`${r.setting}\`` : "-"} | ` +
            `${r.configured ? "yes" : "no"} | ` +
            `${r.resolutionSet ? "8-bit" : "-"} | ` +
            `${r.resolutionInCode ?? "-"} | ` +
            `${r.built ? "yes" : "no"} | ` +
            `${r.ran ? `yes (\`${r.at ?? "?"}\`)` : `no${r.error ? ` -- ${r.error}` : ""}`} |`,
    );
}
lines.push(
    "",
    "`Registers written` looks inside the generated `R_ADC_Create` for any register",
    "write at all, rather than trusting that the file exists: enabling a peripheral",
    "produces the files and registers them while leaving that function empty.",
    "",
    "`In the code` is the stronger check. After asking for 8-bit conversion, the",
    "driver is read for which resolution macro it actually references -- the header",
    "defines both whatever is selected, so only a reference proves anything. A",
    "10-bit reference here would mean the setting was stored and ignored, which is",
    "the failure mode 1.2d exists for.",
    "",
    "Which setting puts the ADC in use differs by family, which is why the column is",
    "there. Assuming one shape is what made the first run of this report claim seven",
    "families could not be configured.",
    "",
);

const report = lines.join("\n");
if (outPath) {
    writeFileSync(outPath, report);
    process.stderr.write(`\nWritten to ${outPath}\n`);
} else {
    process.stdout.write(`\n${report}`);
}
