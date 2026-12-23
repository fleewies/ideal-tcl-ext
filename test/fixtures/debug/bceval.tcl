# Debugger fixture: line numbers are used by the tests, keep them stable.
# Stands for precompiled code: tbcload::bceval runs a script given as text.
namespace eval ::tbcload {}
proc ::tbcload::bceval {script} { uplevel #0 $script }
::tbcload::bceval {
    namespace eval ::pre {
        proc one {} { return 1 }
        proc two {} { return 2 }
    }
}
set r [expr {[::pre::one] + [::pre::two]}]
puts "r=$r"
