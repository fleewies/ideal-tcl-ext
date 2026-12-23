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

# Nested if: word operators inside a braced body
if {$a > 0} {
    if {$b ne "empty"} {}
#          ^^ keyword.operator.word.tcl
    if {$b ni $l} {}
#          ^^ keyword.operator.word.tcl
}

# elseif: word operator in the condition
if {$a eq 0} {} elseif {$b ne 0} {}
#      ^^ keyword.operator.word.tcl
#                          ^^ keyword.operator.word.tcl

# Tab between keyword and brace: expr-braces must still fire
if	{$x ne $y} {}
#      ^^ keyword.operator.word.tcl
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
