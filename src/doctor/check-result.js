export const pass = (name, detail = "") => ({ status: "pass", name, detail });
export const warn = (name, detail = "") => ({ status: "warn", name, detail });
export const fail = (name, detail = "") => ({ status: "fail", name, detail });
