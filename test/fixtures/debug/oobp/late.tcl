# Classes of other files, loaded on first use in several ways.
set dir [file dirname [file normalize [info script]]]
set how [lindex $argv 0]
switch -- $how {
    source {
        proc load {} {
            uplevel #0 [list source $::dir/late_lib.tcl]    ;# BP load
        }
        load
    }
    sourcelocal {
        proc load {} { source $::dir/late_lib.tcl }
        load
    }
    package {
        package ifneeded latelib 1.0 "[list source $dir/late_lib.tcl]; package provide latelib 1.0"
        package require latelib
    }
    auto_index {
        set ::auto_index(LateClass) [list source $dir/late_lib.tcl]
    }
    auto_load {
        set ::auto_index(LateClass) [list source $dir/late_lib.tcl]
        auto_load LateClass
    }
    unknown {
        rename ::unknown ::unknown_tcl
        proc ::unknown {name args} {
            if {$name eq "LateClass"} {
                uplevel #0 [list source $::dir/late_lib.tcl]
                return [uplevel 1 [list $name {*}$args]]
            }
            uplevel 1 [list ::unknown_tcl $name {*}$args]
        }
    }
    evalfile {
        # The text of the file is read, then evaluated: Tcl knows no file.
        set ch [open $dir/late_lib.tcl]
        set text [read $ch]
        close $ch
        uplevel #0 $text
    }
    infoscript {
        # Same, with [info script] set as `source` does.
        set ch [open $dir/late_lib.tcl]
        set text [read $ch]
        close $ch
        set old [info script]
        info script $dir/late_lib.tcl
        uplevel #0 $text
        info script $old
    }
    methods {
        # The class exists, its methods come from another file on first call.
        oo::class create LateClass {
            method unknown {name args} {
                source $::dir/late_methods.tcl
                my $name {*}$args
            }
        }
    }
}
set o [LateClass new]
$o hello
$o added
$o continued 1 2
puts done
