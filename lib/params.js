// Small helpers for reading request parameters safely.

// Express has already decoded params and query values. This only undoes a
// second encoding from older clients, and leaves the value alone if it is not
// valid (a literal "100%" would otherwise throw).
function safeDecode(value) {
    if (typeof value !== 'string') return value;
    try {
        return decodeURIComponent(value);
    } catch (error) {
        return value;
    }
}

// A query value as a string: the first of a repeated param, or undefined for
// anything else (missing, ?team[x]=1 objects).
function queryString(value) {
    if (Array.isArray(value)) value = value[0];
    return typeof value === 'string' ? value : undefined;
}

module.exports = { safeDecode, queryString };
