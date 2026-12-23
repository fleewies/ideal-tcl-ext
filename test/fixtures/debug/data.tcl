# Debugger fixture for variable display: line numbers are used by the tests.
set plain "hello world"
set nums [list 1 2 3]
set matrix [list [list 1 2] [list 3 4]]
set person [dict create name Ada langs [list tcl c] address [dict create city Paris zip 75001]]
set emptyDict [dict create]
array set config {host localhost port 8080}
set config(tags) [list a b]
namespace eval ::store {
    variable items [dict create apple 3 pear 5]
}
proc inspect {} {
    set local [dict create k v]
    return $local
}
inspect
puts "end"
