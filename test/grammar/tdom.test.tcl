# SYNTAX TEST "source.tcl" "tDOM"

package require tdom
set doc [dom parse $xml]
#        ^^^ keyword.control.builtin.tcl
#            ^^^^^ entity.name.function.subcommand.tcl

set root [$doc documentElement]
#         ^ punctuation.definition.variable.tcl
#          ^^^ variable.tcl
#              ^^^^^^^^^^^^^^^ entity.name.function.subcommand.tcl

foreach node [$root selectNodes {//item[@id]}] {
#                   ^^^^^^^^^^^ entity.name.function.subcommand.tcl
    puts [$node @id]
#               ^^^ entity.name.function.subcommand.tcl
    $node setAttribute done 1
#         ^^^^^^^^^^^^ entity.name.function.subcommand.tcl
}

domNode $root asXML -indent 2
# <------ keyword.control.builtin.tcl
#             ^^^^^ entity.name.function.subcommand.tcl

$doc delete
#    ^^^^^^ entity.name.function.subcommand.tcl

$obj childNodesX
#    ^^^^^^^^^^^ - entity.name.function.subcommand.tcl
