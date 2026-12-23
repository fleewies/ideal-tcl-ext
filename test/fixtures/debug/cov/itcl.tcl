# Coverage fixture: [incr Tcl]. Line numbers are used by src/test/unit/coverage.test.ts, keep them stable.
package require Itcl
itcl::class Counter {
    variable n 0
    constructor {} {
        set n 1
    }
    method bump {} {
        incr n
    }
    method idle {} {
        return idle
    }
}
itcl::body Counter::idle {} {
    return idle
}
Counter c
c bump
puts "bumped=[c bump]"
