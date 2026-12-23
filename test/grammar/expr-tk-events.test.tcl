# SYNTAX TEST "source.tcl" "expr operators, Tk events and bind % substitutions"

if {$a eq "x" && $b ne {y} || $c in $l} { puts ok }
#      ^^ keyword.operator.wordlike.tcl
#             ^^ keyword.operator.expression.tcl
#                   ^^ keyword.operator.wordlike.tcl
#                                ^^ keyword.operator.wordlike.tcl
set y [expr {sin($x) ** 2 >= 10 % 3}]
#            ^^^ entity.name.function.math.tcl
#                    ^^ keyword.operator.expression.tcl
#                         ^^ keyword.operator.expression.tcl
while {$i ni $done} { incr i }
#         ^^ keyword.operator.wordlike.tcl
set l [list in eq]
#           ^^ - keyword.operator.expression

# Nested if: word operators inside a braced body
if {$a > 0} {
    if {$b ne "empty"} {}
#          ^^ keyword.operator.wordlike.tcl
    if {$b ni $l} {}
#          ^^ keyword.operator.wordlike.tcl
}

# elseif: word operator in the condition
if {$a eq 0} {} elseif {$b ne 0} {}
#      ^^ keyword.operator.wordlike.tcl
#                          ^^ keyword.operator.wordlike.tcl

# Tab between keyword and brace: expr-braces must still fire
if	{$x ne $y} {}
#      ^^ keyword.operator.wordlike.tcl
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

# for: second argument is an expression, first and third are scripts
for {set i 0} {$i < 10} {incr i} {}
#              ^ - keyword.control.tcl
#                 ^ keyword.operator.expression.tcl
for {set i 0} {$i ne $end} {incr i} {}
#                 ^^ keyword.operator.wordlike.tcl
for {set i ${n}} {$i < 10} {incr i} {}
#                    ^ keyword.operator.expression.tcl
for {set i ${n}} {$i ne $end} {incr i} {}
#                    ^^ keyword.operator.wordlike.tcl
