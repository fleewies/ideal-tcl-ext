# Dynamic breakpoints in Tk event callbacks; line numbers are used by the tests.
package require Tk
set n 0
proc onTick {} {
    global n
    incr n
    puts "tk $n"
    if {$n >= 300} {
        destroy .
        return
    }
    after 30 onTick
}
label .l -text hi
pack .l
after 30 onTick
