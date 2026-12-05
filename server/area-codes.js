// Area code -> the time zone(s) it covers, for texting quiet hours.
// Generated from the North American Numbering Plan Administrator's NPA database,
// https://reports.nanpa.com/public/npa_report.csv (file date 12/05/2026), in-service geographic codes only,
// with fixes where the NANPA letter gives the wrong clock: Arizona, Saskatchewan and the Caribbean skip daylight
// saving; 928, 775, 907, 709/879 and 867 cover more than one zone; parts of 306 (Lloydminster, Creighton),
// 334 (Phenix City), 580 (Kenton) and 418 (Lower North Shore, Magdalen Islands) keep a neighbour's clock;
// overlays share their parent's zones.
// Regenerate with: python tools/area-codes-from-nanpa.py npa_report.csv server/area-codes.js
// A code listed under several zones is only "awake" when it is daytime in all of them.
const BY_ZONE = {
  'America/New_York': '201 202 203 207 212 215 216 220 223 227 229 231 234 239 240 248 252 260 267 269 272 276 283 301 302 304 305 313 315 317 321 324 326 329 330 332 336 339 347 351 352 363 380 386 401 404 407 410 412 413 419 434 436 440 443 445 463 465 470 472 475 478 484 502 508 513 516 517 518 540 551 561 567 570 571 582 585 586 603 607 609 610 614 616 617 624 631 640 645 646 656 667 678 679 680 681 686 689 703 704 706 716 717 718 724 727 728 732 734 740 743 754 757 762 765 770 771 772 774 781 786 802 803 804 810 813 814 821 826 828 835 838 839 843 845 848 854 856 857 859 860 862 863 864 865 878 904 908 910 912 914 917 919 929 934 937 941 943 947 948 954 959 973 978 980 984 989',
  'America/Winnipeg': '204 431 584',
  'America/Chicago': '205 210 214 217 218 224 225 228 235 251 254 256 262 274 281 309 312 314 316 318 319 320 325 327 331 337 346 353 361 402 405 409 414 417 430 432 447 457 464 469 471 479 501 504 507 512 515 531 534 539 557 563 572 573 601 608 612 615 618 621 629 630 636 641 651 659 660 662 682 708 712 713 715 726 730 731 737 763 769 773 779 806 815 816 817 830 832 847 861 870 872 901 903 913 918 920 924 936 938 940 945 952 956 972 975 979 985',
  'America/Los_Angeles': '206 209 213 253 279 310 323 341 350 357 360 369 408 415 424 425 442 503 509 510 530 559 562 564 619 626 628 650 657 661 669 702 707 714 725 738 747 760 805 818 820 831 837 840 858 909 916 925 949 951 971',
  'America/Denver America/Los_Angeles': '208 458 541 986',
  'America/New_York America/Chicago': '219 270 364 423 448 574 606 729 812 850 906 930 931',
  'America/Toronto': '226 249 263 289 343 354 365 382 416 437 438 450 468 514 519 548 579 613 647 683 705 742 753 819 873 905 942',
  'America/Vancouver America/Edmonton': '236 250 257 672 778',
  'America/Nassau': '242',
  'America/Barbados': '246',
  'America/Anguilla': '264',
  'America/Antigua': '268',
  'America/Tortola': '284',
  'America/Denver': '303 307 385 406 435 505 575 719 720 748 801 970 983',
  'America/Regina America/Edmonton America/Winnipeg': '306 474 639',
  'America/Chicago America/Denver': '308 580 605 620 701 785 915',
  'America/Chicago America/New_York': '334 483',
  'America/St_Thomas': '340',
  'America/Cayman': '345',
  'America/Toronto America/Blanc-Sablon America/Halifax': '367 418 581',
  'America/Edmonton': '368 403 587 780 825',
  'America/Halifax': '428 506 782 902',
  'Atlantic/Bermuda': '441',
  'America/Grenada': '473',
  'America/Phoenix': '480 520 602 623',
  'America/Vancouver': '604',
  'America/Grand_Turk': '649',
  'America/Jamaica': '658 876',
  'America/Montserrat': '664',
  'Pacific/Saipan': '670',
  'Pacific/Guam': '671',
  'Pacific/Pago_Pago': '684',
  'America/St_Johns America/Halifax': '709 879',
  'America/Lower_Princes': '721',
  'America/St_Lucia': '758',
  'America/Dominica': '767',
  'America/Los_Angeles America/Denver': '775',
  'America/St_Vincent': '784',
  'America/Puerto_Rico': '787 939',
  'America/Winnipeg America/Toronto': '807',
  'Pacific/Honolulu': '808',
  'America/Santo_Domingo': '809 829 849',
  'America/Whitehorse America/Edmonton America/Winnipeg America/Toronto': '867',
  'America/Port_of_Spain': '868',
  'America/St_Kitts': '869',
  'America/Anchorage America/Adak': '907',
  'America/Phoenix America/Denver': '928',
};

export const AREA_CODE_ZONES = new Map();
for (const [zones, codes] of Object.entries(BY_ZONE)) for (const c of codes.split(' ')) AREA_CODE_ZONES.set(c, zones.split(' '));
export const AREA_CODE_SOURCE = 'NANPA NPA database, file date 12/05/2026';
