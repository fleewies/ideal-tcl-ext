# Dynamic breakpoint fixture: Tk app with a repeating callback. Keep line numbers stable.
package require Tk
set n 0
proc onTick {} {
    global n
    incr n
    set m $n
    after 10 onTick
}
ttk::label .l -textvariable n
pack .l
onTick
