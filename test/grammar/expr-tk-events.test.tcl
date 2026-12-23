# SYNTAX TEST "source.tcl" "expr operators, Tk events and bind % substitutions"

if {$a eq "x" && $b ne {y} || $c in $l} { puts ok }
#      ^^ keyword.operator.word.tcl
#             ^^ support.type.operator.tcl
#                   ^^ keyword.operator.word.tcl
#                                ^^ keyword.operator.word.tcl
set y [expr {sin($x) ** 2 >= 10 % 3}]
#            ^^^ entity.name.function.math.tcl
#                    ^^ support.type.operator.tcl
#                         ^^ support.type.operator.tcl
while {$i ni $done} { incr i }
#         ^^ keyword.operator.word.tcl
set l [list in eq]
#           ^^ - support.type.operator
set s [format "%d items" $n]
#              ^^ - constant.character.format.placeholder.bind.tk

bind . <Control-s> {save %W; puts "%x %y"}
#      ^^^^^^^^^^^ constant.other.event.tk
#                        ^^ constant.character.format.placeholder.bind.tk
#                                  ^^ constant.character.format.placeholder.bind.tk
bind $w <<ComboboxSelected>> [list cb %W]
#       ^^^^^^^^^^^^^^^^^^^^ constant.other.event.tk
#                                     ^^ constant.character.format.placeholder.bind.tk
bind .t <Double-Button-1> {
    if {%b == 1} { puts %W }
#       ^^ constant.character.format.placeholder.bind.tk
#                       ^^ constant.character.format.placeholder.bind.tk
}
event generate .t <<Paste>>
#                 ^^^^^^^^^ constant.other.event.tk
