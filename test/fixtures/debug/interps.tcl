# Debugger fixture: the program creates its own interpreters (issue seen with
# a TclOO class that runs a configuration script in a child interpreter).
oo::class create Config {
    variable child
    constructor {script} {
        set child [interp create]
        interp eval $child {proc command {name args} {lappend ::cmds $name [llength $args]}}
        my define $script
    }
    method define {script} {
        interp eval $child $script
    }
    method count {} {
        interp eval $child {llength $::cmds}
    }
}
set cfg [Config new {
    for {set i 0} {$i < 20000} {incr i} {
        set userparams [list a b c $i]
        set args [lreplace $userparams end end args]
        command progressbar default $args
    }
}]
set safe [interp create -safe]
set n [interp eval $safe {set s 0; for {set i 0} {$i < 20000} {incr i} {incr s $i}; set s}]
set short [interp cr]
set nested [interp eval $short {
    set g [interp create]
    interp eval $g {set s 0; for {set i 0} {$i < 20000} {incr i} {incr s}; set s}
}]
puts "config=[$cfg count] safe=$n nested=$nested"
