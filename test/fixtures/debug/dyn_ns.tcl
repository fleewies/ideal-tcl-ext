# Dynamic breakpoint fixture: namespaced proc called repeatedly. Keep line numbers stable.
namespace eval app {
    proc work {i} {
        set a [expr {$i * 2}]
        return $a
    }
    proc main {} {
        set i 0
        while {1} {
            work [incr i]
            after 2
        }
    }
}
app::main
