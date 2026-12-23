# SYNTAX TEST "source.tcl" "Tk"

package require Tk
# <------- keyword.other.tcl

wm title . "Demo"
# <-- support.function.tk
#        ^ entity.name.tag.widget.tk

ttk::button .top.ok -text "OK" -command {destroy .top}
# <----------- support.class.widget.tk
#           ^^^^^^^ entity.name.tag.widget.tk
#                   ^^^^^ variable.parameter.option.tcl
#                              ^^^^^^^^ variable.parameter.option.tcl
#                                        ^^^^^^^ support.function.tk
#                                                ^^^^ entity.name.tag.widget.tk

grid .top.ok -row 0 -column 1 -sticky nsew
# <---- support.function.tk
#                 ^ - constant.numeric

bind .c <Button-1> {%W scan mark %x %y}
# <---- support.function.tk

canvas .c -width 400 -height 300 -bg #ffffff
#                                    ^^^^^^^ - comment
