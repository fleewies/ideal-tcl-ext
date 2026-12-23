proc twoArgs {a b} {
    return $a$b
}
twoArgs 1
twoArgs 1 2 3
llength
undefinedThing 42
proc broken {} {
    if {1} {
        puts open
    puts after
}
