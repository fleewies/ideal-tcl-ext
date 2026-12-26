# Coverage fixture: its output must be the same with and without coverage (src/test/unit/coverage.test.ts).
set a 1
proc zz {} {
    set b 2
    error oops
}
zz
