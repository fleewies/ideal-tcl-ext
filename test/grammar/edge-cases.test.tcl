# SYNTAX TEST "source.tcl" "Edge cases found while testing v0.1"

# --- a `[` or `"` inside braces is literal: it must not swallow the file
set open {[}
#          ^ punctuation.section.block.end.tcl
set q {"}
#       ^ punctuation.section.block.end.tcl
puts "after"
# <---- keyword.control.builtin.tcl
#    ^^^^^^^ meta.string.quoted.double.tcl

# --- comment right after the `{` of a script body
if {$x} { # note
#         ^^^^^^ comment.line.number-sign.tcl
    incr x
#   ^^^^ keyword.control.builtin.tcl
}
# <- punctuation.section.block.end.tcl
proc f {} { # braces in a comment still count: {x}
    return
#   ^^^^^^ keyword.control.tcl
}
# <- punctuation.section.block.end.tcl
set color {#ff0000}
#          ^^^^^^^ - comment

# --- a trailing backslash continues a comment
# first line \
  still the comment
# ^^^^^^^^^^^^^^^^^ comment.line.number-sign.tcl
puts ok
# <---- keyword.control.builtin.tcl

# --- command names used as arguments are not highlighted
puts after
#    ^^^^^ - support.function
set text ""; set list {}; dict set d k v
#   ^^^^ - support.class.widget.tk
#                ^^^^ - support.function
#                              ^^^ - support.function
pack .f -side left
# <---- support.function.tk
    lappend out x
#   ^^^^^^^ keyword.control.builtin.tcl
if {1} then { } else { }
#      ^^^^ keyword.control.tcl
#               ^^^^ keyword.control.tcl
itcl::class Foo { public variable x 0; private method go {} {} }
#                 ^^^^^^ keyword.other.oo.tcl
#                        ^^^^^^^^ keyword.other.tcl
#                                              ^^^^^^ storage.type.function.method.tcl
#                                                     ^^ entity.name.function.method.tcl
return [self]
#       ^^^^ keyword.other.oo.tcl
