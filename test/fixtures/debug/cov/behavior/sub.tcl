set sub 1
if {$sub} {
    set u é
}
puts [list [file tail [info script]] [string length $u]]
{{{ junk