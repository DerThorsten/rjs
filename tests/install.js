// The test of R.install (conda packages from the channel into the running R).
// It runs in node (test_node.mjs --install) and in a page (page.html?install),
// with and without threads. It downloads from prefix.dev.
//   runInstall(R, log) -> [{name, ok, note, error}]

function expect(value, wanted) {
  if (JSON.stringify(value) !== JSON.stringify(wanted)) throw new Error(`got ${JSON.stringify(value)}, expected ${JSON.stringify(wanted)}`);
}

export async function runInstall(R, log = () => {}) {
  const results = [];
  const check = async (name, f) => {
    try {
      results.push({ name, ok: true, note: await f() });
    } catch (error) {
      results.push({ name, ok: false, error: String(error?.message ?? error) });
    }
  };
  const version = R.eval("as.character(getRversion())");

  await check("install: not there before", () => expect(R.eval("requireNamespace('dplyr', quietly = TRUE)"), false));
  await check("install: r-dplyr and what it needs", async () => {
    const added = await R.install(["r-dplyr"], { log });
    const names = added.map((p) => p.name);
    for (const name of ["r-dplyr", "r-rlang", "r-vctrs", "r-generics"]) if (!names.includes(name)) throw new Error(`${name} is not in ${names}`);
    for (const name of ["r-base", "r-jsonlite"]) if (names.includes(name)) throw new Error(`${name} was installed again`);
    const megabytes = added.reduce((sum, p) => sum + p.size, 0) / 1e6;
    return `${added.length} packages, ${megabytes.toFixed(1)} MB, ${Math.max(...added.map((p) => p.seconds))} s to download and unpack`;
  });
  await check("install: R is the same R", () => {
    expect(R.eval("as.character(getRversion())"), version);
    expect(R.installed.filter((p) => p.name === "r-base").length, 1);
  });
  await check("install: compiled code is loaded before R asks for it", () => {
    for (const name of ["dplyr", "rlang", "vctrs"]) {
      if (!R.module.LDSO.loadedLibsByName[`/lib/R/library/${name}/libs/${name}.so`]) throw new Error(`${name}.so is not loaded`);
    }
  });
  await check("install: library(dplyr) works", () => {
    R.eval("suppressMessages(library(dplyr))");
    expect(R.eval("mtcars |> filter(cyl == 4) |> summarise(n = n(), mpg = round(mean(mpg), 2)) |> as.list()"), { n: 11, mpg: 26.66 });
    expect(R.eval("as.character(packageVersion('dplyr')) >= '1.1'"), true);
  });
  await check("install: again is nothing to do", async () => expect(await R.install(["r-dplyr"]), []));
  await check("install: a package that does not exist is an error", async () => {
    let error = null;
    await R.install(["r-this-package-does-not-exist"]).catch((e) => (error = e));
    if (!error) throw new Error("no error");
    return String(error.message).split("\n")[0].slice(0, 80);
  });
  await check("install: a second package", async () => {
    const added = await R.install("r-yaml", { log });
    expect(added.map((p) => p.name), ["r-yaml"]);
    expect(R.eval("yaml::yaml.load('a: [1, 2]')$a"), [1, 2]);
  });
  // dyn.load in evalAsync loads the library asynchronously (R waits with JSPI)
  await check("install: without loading; library() in evalAsync loads asynchronously", async () => {
    await R.install(["r-stringi"], { log, load: false });
    const so = "/lib/R/library/stringi/libs/stringi.so";
    if (R.module.LDSO.loadedLibsByName[so]) throw new Error("stringi.so is loaded already");
    const before = R.module.rjs.preloaded;
    expect(await R.evalAsync("library(stringi); stri_reverse('abc')"), "cba");
    const count = R.module.rjs.preloaded - before;
    if (R.jspi && count < 1) throw new Error("stringi.so was not loaded asynchronously");
    return `stringi.so ${(R.FS.stat(so).size / 1e6).toFixed(1)} MB, ${count} loaded asynchronously (jspi: ${R.jspi})`;
  });
  return results;
}
